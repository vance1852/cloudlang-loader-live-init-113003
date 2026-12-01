// 模块语言词法分析器。
// 关键字来自 fixtures/program.txt 草案：module/live/object/export/import/from/
// init/register/read/await，另扩展 func/return/if/else/true/false/null。

const KEYWORDS = new Set([
  'module', 'live', 'object', 'export', 'import', 'from', 'as', 'init',
  'register', 'read', 'await', 'func', 'return', 'if', 'else',
  'true', 'false', 'null',
]);

const TWO_CHAR = new Set(['==', '!=', '<=', '>=', '&&', '||']);
const ONE_CHAR = new Set(['{', '}', '(', ')', ';', ',', '.', '*', '=', '+', '-', '/', '!', '<', '>']);

export class LexError extends Error {
  constructor(message, loc) {
    super(`${loc.file}:${loc.line}:${loc.col}: ${message}`);
    this.name = 'LexError';
    this.loc = loc;
  }
}

export function tokenize(source, file = '<source>') {
  const tokens = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const locHere = () => ({ file, line, col });
  const advance = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (source[i] === '\n') { line++; col = 1; } else { col++; }
      i++;
    }
  };

  while (i < source.length) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { advance(); continue; }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') advance();
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const start = locHere();
      advance(2);
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) advance();
      if (i >= source.length) throw new LexError('块注释没有闭合', start);
      advance(2);
      continue;
    }
    const start = locHere();
    if (ch === '"' || ch === "'") {
      const quote = ch;
      advance();
      let value = '';
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
          advance();
          if (i >= source.length) throw new LexError('字符串转义没有结束', start);
          const esc = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'" }[source[i]] ?? source[i];
          value += esc;
          advance();
        } else {
          if (source[i] === '\n') throw new LexError('字符串不能跨行', start);
          value += source[i];
          advance();
        }
      }
      if (i >= source.length) throw new LexError('字符串没有闭合', start);
      advance();
      tokens.push({ type: 'str', value, loc: start });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let num = '';
      while (i < source.length && /[0-9.]/.test(source[i])) { num += source[i]; advance(); }
      tokens.push({ type: 'num', value: Number(num), loc: start });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let ident = '';
      while (i < source.length) {
        if (/[A-Za-z0-9_$]/.test(source[i])) { ident += source[i]; advance(); }
        // kebab-case：连字符两侧都紧贴标识符字符时并入，a - b 仍按减号处理
        else if (source[i] === '-' && /[A-Za-z_$]/.test(source[i + 1] || '')
          && /[A-Za-z0-9_$]/.test(source[i - 1] || '')) {
          ident += '-'; advance();
        } else break;
      }
      tokens.push({ type: KEYWORDS.has(ident) ? 'kw' : 'ident', value: ident, loc: start });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (TWO_CHAR.has(two)) { advance(2); tokens.push({ type: 'punct', value: two, loc: start }); continue; }
    if (ONE_CHAR.has(ch)) { advance(); tokens.push({ type: 'punct', value: ch, loc: start }); continue; }
    throw new LexError(`无法识别的字符 ${JSON.stringify(ch)}`, start);
  }
  tokens.push({ type: 'eof', value: '', loc: locHere() });
  return tokens;
}
