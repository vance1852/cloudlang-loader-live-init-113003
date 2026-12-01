// 模块语言语法分析器（递归下降 + Pratt 表达式）。
//
// 程序     := module*
// module   := 'module' name kind '{' stmt* '}'
// kind     := 'live' | 'object'
// stmt     := import | export | await | init | register | func | let | if | return
//             | expr ';' | ';'
// import   := 'import' name (',' name)* 'from' name ';'
// export   := 'export' 'live' name '=' expr ';'
//           | 'export' name '=' expr ';'
//           | 'export' name ';'                       （声明并等待后续 init 写入）
//           | 'export' '{' name (',' name)* '}' 'from' name ';'
//           | 'export' '*' 'from' name ';'
// await    := 'await' name (',' name)* ';'
// init     := 'init' assignTarget '=' expr ';'
// register := 'register' expr ';'
// func     := 'func' name '(' params ')' '{' stmt* '}'
// let      := 'let' name ('=' expr)? ';'
// 表达式中的 read 为一元运算符：read x、read x.prop。

import { LexError, tokenize } from './lexer.mjs';

export class ParseError extends Error {
  constructor(message, loc) {
    super(`${loc.file}:${loc.line}:${loc.col}: ${message}`);
    this.name = 'ParseError';
    this.loc = loc;
  }
}

export function parse(tokens, file = '<source>') {
  let pos = 0;
  const peek = (off = 0) => tokens[pos + off];
  const next = () => tokens[pos++];
  const at = (value, type = 'kw') => peek().type === type && peek().value === value;
  const atPunct = value => peek().type === 'punct' && peek().value === value;

  function eat(value, type = 'kw') {
    if (!at(value, type)) {
      throw new ParseError(`期望 ${JSON.stringify(value)}，遇到 ${JSON.stringify(peek().value || peek().type)}`, peek().loc);
    }
    return next();
  }
  function eatPunct(value) {
    if (!atPunct(value)) {
      throw new ParseError(`期望 ${JSON.stringify(value)}，遇到 ${JSON.stringify(peek().value || peek().type)}`, peek().loc);
    }
    return next();
  }
  function eatIdent(what = '标识符') {
    const t = peek();
    if (t.type !== 'ident') throw new ParseError(`期望${what}，遇到 ${JSON.stringify(t.value || t.type)}`, t.loc);
    return next();
  }
  function semicolon() {
    if (atPunct(';')) return next();
    throw new ParseError(`期望 ';'，遇到 ${JSON.stringify(peek().value || peek().type)}`, peek().loc);
  }

  // ---- 表达式 ----
  const PRECEDENCE = {
    '||': 2, '&&': 3,
    '==': 4, '!=': 4,
    '<': 5, '>': 5, '<=': 5, '>=': 5,
    '+': 6, '-': 6,
    '*': 7, '/': 7,
  };

  function parseExpr(minPrec = 0) {
    let left = parseUnary();
    while (peek().type === 'punct' && PRECEDENCE[peek().value] >= minPrec) {
      const op = next();
      const right = parseExpr(PRECEDENCE[op.value] + 1);
      left = { kind: 'binary', op: op.value, left, right, loc: op.loc };
    }
    return left;
  }

  function parseUnary() {
    if (at('read') || at('await')) {
      const op = next();
      const arg = parseUnary();
      return { kind: 'read', arg, loc: op.loc };
    }
    if (peek().type === 'punct' && (peek().value === '!' || peek().value === '-')) {
      const op = next();
      return { kind: 'unary', op: op.value, arg: parseUnary(), loc: op.loc };
    }
    return parsePostfix();
  }

  function parsePostfix() {
    let node = parsePrimary();
    for (;;) {
      if (atPunct('.')) {
        const dot = next();
        const prop = eatIdent('属性名');
        node = { kind: 'member', object: node, property: prop.value, loc: dot.loc };
      } else if (atPunct('(')) {
        const lp = next();
        const args = [];
        if (!atPunct(')')) {
          do { args.push(parseExpr()); } while (atPunct(',') && next());
        }
        eatPunct(')');
        node = { kind: 'call', callee: node, args, loc: lp.loc };
      } else break;
    }
    return node;
  }

  function parsePrimary() {
    const t = peek();
    if (t.type === 'num' || t.type === 'str') { next(); return { kind: 'literal', value: t.value, loc: t.loc }; }
    if (at('true') || at('false')) { next(); return { kind: 'literal', value: t.value === 'true', loc: t.loc }; }
    if (at('null')) { next(); return { kind: 'literal', value: null, loc: t.loc }; }
    if (atPunct('(')) {
      next();
      const inner = parseExpr();
      eatPunct(')');
      return inner;
    }
    if (t.type === 'ident') {
      next();
      return { kind: 'ident', name: t.value, loc: t.loc };
    }
    throw new ParseError(`无法解析表达式，遇到 ${JSON.stringify(t.value || t.type)}`, t.loc);
  }

  function parseAssignTarget() {
    const start = peek();
    let target = parsePostfix();
    if (target.kind !== 'ident' && target.kind !== 'member') {
      throw new ParseError('赋值目标必须是绑定名或对象属性', start.loc);
    }
    return target;
  }

  // ---- 语句 ----
  function parseBlock() {
    const stmts = [];
    eatPunct('{');
    while (!atPunct('}')) stmts.push(parseStmt());
    eatPunct('}');
    return stmts;
  }

  function parseStmt() {
    if (atPunct(';')) { next(); return { kind: 'empty', loc: peek().loc }; }
    if (at('import')) return parseImport();
    if (at('export')) return parseExport();
    if (at('await')) return parseAwait();
    if (at('init')) return parseInit();
    if (at('register')) {
      const loc = next().loc;
      const expr = parseExpr();
      semicolon();
      return { kind: 'register', expr, loc };
    }
    if (at('func')) return parseFunc(false);
    if (at('let')) return parseLet();
    if (at('if')) return parseIf();
    if (at('return')) {
      const loc = next().loc;
      const arg = atPunct(';') ? null : parseExpr();
      semicolon();
      return { kind: 'return', arg, loc };
    }
    // 表达式语句，允许顶层赋值 target = expr;
    const loc = peek().loc;
    let target = parseAssignTarget();
    if (atPunct('=')) {
      next();
      const value = parseExpr();
      semicolon();
      return { kind: 'assign', target, value, loc };
    }
    const expr = target;
    semicolon();
    return { kind: 'expr', expr, loc };
  }

  function parseImport() {
    const loc = next().loc;
    const names = [];
    do {
      const exported = eatIdent().value;
      let local = exported;
      if (at('as')) { next(); local = eatIdent().value; }
      names.push({ exported, local });
    } while (atPunct(',') && next());
    eat('from');
    const source = eatIdent().value;
    semicolon();
    return { kind: 'import', names, source, loc };
  }  function parseExport() {
    const loc = next().loc; // export
    if (at('func')) return parseFunc(true, loc);
    if (at('live')) {
      next();
      const name = eatIdent().value;
      eatPunct('=');
      const value = parseExpr();
      semicolon();
      return { kind: 'export-live', name, value, loc };
    }
    if (atPunct('{')) {
      next();
      const names = [eatIdent().value];
      while (atPunct(',') && next()) names.push(eatIdent().value);
      eatPunct('}');
      eat('from');
      const source = eatIdent().value;
      semicolon();
      return { kind: 'reexport', names, source, loc };
    }
    if (atPunct('*')) {
      next();
      eat('from');
      const source = eatIdent().value;
      semicolon();
      return { kind: 'reexport-star', source, loc };
    }
    const name = eatIdent().value;
    if (atPunct('=')) {
      next();
      const value = parseExpr();
      semicolon();
      return { kind: 'export-plain', name, value, loc };
    }
    semicolon();
    return { kind: 'export-decl', name, loc };
  }

  function parseAwait() {
    const loc = next().loc;
    const sources = [eatIdent().value];
    while (atPunct(',') && next()) sources.push(eatIdent().value);
    semicolon();
    return { kind: 'await', sources, loc };
  }

  function parseInit() {
    const loc = next().loc;
    const target = parseAssignTarget();
    eatPunct('=');
    const value = parseExpr();
    semicolon();
    return { kind: 'init', target, value, loc };
  }

  function parseFunc(exported = false, exportLoc = null) {
    const loc = exported ? exportLoc : peek().loc;
    eat('func');
    const name = eatIdent().value;
    eatPunct('(');
    const params = [];
    if (!atPunct(')')) {
      do { params.push(eatIdent().value); } while (atPunct(',') && next());
    }
    eatPunct(')');
    const body = parseBlock();
    return { kind: 'func', name, params, body, loc, exported };
  }

  function parseLet() {
    const loc = next().loc;
    const name = eatIdent().value;
    let value = null;
    if (atPunct('=')) { next(); value = parseExpr(); }
    semicolon();
    return { kind: 'let', name, value, loc };
  }

  function parseIf() {
    const loc = next().loc;
    eatPunct('(');
    const test = parseExpr();
    eatPunct(')');
    const consequent = atPunct('{') ? parseBlock() : [parseStmt()];
    let alternate = null;
    if (at('else')) {
      next();
      alternate = atPunct('{') ? parseBlock() : [parseStmt()];
    }
    return { kind: 'if', test, consequent, alternate, loc };
  }

  // ---- 程序 ----
  const modules = [];
  const seen = new Set();
  while (peek().type !== 'eof') {
    const start = peek();
    eat('module');
    const nameTok = eatIdent();
    if (seen.has(nameTok.value)) throw new ParseError(`模块 ${nameTok.value} 重复定义`, nameTok.loc);
    seen.add(nameTok.value);
    let kind = 'live';
    if (at('live')) { next(); kind = 'live'; }
    else if (at('object')) { next(); kind = 'object'; }
    else throw new ParseError(`期望 'live' 或 'object'，遇到 ${JSON.stringify(peek().value || peek().type)}`, peek().loc);
    const body = parseBlock();
    modules.push({ kind: 'module', name: nameTok.value, target: kind, body, loc: start.loc });
  }
  return { kind: 'program', file, modules };
}

export function parseSource(source, file = '<source>') {
  try {
    return parse(tokenize(source, file), file);
  } catch (err) {
    if (err instanceof LexError) throw err;
    throw err;
  }
}
