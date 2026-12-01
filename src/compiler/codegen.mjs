// 代码生成：把分析结果编译为运行时可执行的单包 JavaScript。
//
// 不变量：
//   1. 所有引用都指向真实单元（$cell），循环依赖不使用 null/undefined 占位，
//      未赋值读取由运行时抛 TDZ 错误并给出读取位置；
//   2. register 与模块初始化在同一加载实例内只发生一次（$ensure 去重）；
//   3. live 目标用 getter 保实时；legacy 目标仅在链接器裁决可发版时生成，
//      其宿主表面为一次性取值；
//   4. await 边生成惰性命名空间，初始化期触碰即报异步阻断（含位置）。

import { createHash } from 'node:crypto';
import { link } from './linker.mjs';

export function generate(program, analysis, targetSpecs, entrySpecs) {
  const { mods, cells } = analysis;
  const { reports } = link(analysis, targetSpecs);
  const targets = targetSpecs.map(t => t.id);

  const artifacts = targets.map(targetId => {
    const target = targetSpecs.find(t => t.id === targetId);
    const blockedEntries = new Set(
      reports.filter(r => r.target === targetId && !r.shippable).map(r => r.entry));

    const locs = [];
    const locIndex = loc => {
      const key = `${loc.file}:${loc.line}:${loc.col}`;
      let i = locs.findIndex(l => l === key);
      if (i < 0) { i = locs.length; locs.push(key); }
      return i;
    };

    const cellMeta = {};
    for (const [id, cell] of cells) {
      cellMeta[id] = { mod: cell.mod, name: cell.name, kind: cell.kind, loc: locIndex(cell.loc) };
    }

    const moduleSrc = [...mods.values()]
      .map(rec => genModule(rec, target, locIndex, mods, cells)).join(',\n');
    const entryMeta = {};
    for (const spec of entrySpecs) {
      entryMeta[spec.id] = { root: spec.root, blocked: blockedEntries.has(spec.id) };
    }

    const code = `// 离线打包产物，由 pack 生成。目标端：${targetId}（getter=${target.getter}）
export const BUNDLE = {
  target: ${JSON.stringify(targetId)},
  getterCapable: ${target.getter ? 'true' : 'false'},
  locs: ${JSON.stringify(locs)},
  cells: ${JSON.stringify(cellMeta)},
  entries: ${JSON.stringify(entryMeta)},
  modules: {
${moduleSrc}
  }
};
`;
    const hash = createHash('sha256').update(code).digest('hex');
    return { target: targetId, code, hash, blockedEntries: [...blockedEntries] };
  });

  return { artifacts, reports };
}

const q = n => JSON.stringify(n);

function resolveCell(cells, id) {
  let cell = cells.get(id);
  if (cell.kind === 'import' && cell.aliasOf) return cell.aliasOf;
  return id;
}

function genModule(rec, target, locIndex, mods, cells) {
  const lines = [];
  lines.push(`${q(rec.name)}: {`);
  lines.push(`  name: ${q(rec.name)}, kind: ${q(rec.target)}, loc: ${locIndex(rec.ast.loc)},`);
  lines.push(`  staticDeps: ${JSON.stringify([...rec.staticDeps])},`);
  lines.push(`  lazyDeps: ${JSON.stringify([...rec.lazyDeps])},`);

  const localMap = {};
  for (const [name, id] of rec.locals) localMap[name] = id;
  lines.push(`  locals: ${JSON.stringify(localMap)},`);

  const exportMap = {};
  for (const [name, id] of rec.exports) exportMap[name] = resolveCell(cells, id);
  lines.push(`  exports: ${JSON.stringify(exportMap)},`);
  if (rec.starReexport) lines.push(`  starReexport: ${q(rec.starReexport)},`);

  // import 单元 -> 远端真实单元（运行时建别名，环上不复制值）
  const aliases = [];
  for (const imp of rec.imports) {
    const srcRec = mods.get(imp.source);
    for (const n of imp.names) {
      aliases.push([rec.locals.get(n.local), resolveCell(cells, srcRec.exports.get(n.exported))]);
    }
  }
  lines.push(`  aliases: ${JSON.stringify(aliases)},`);

  // 惰性命名空间：[本地单元, 源模块名, 位置]
  const lazy = rec.lazyEdges.map(e => [rec.locals.get(e.source), e.source, locIndex(e.loc)]);
  lines.push(`  lazy: ${JSON.stringify(lazy)},`);

  // 提升的函数（参数是裸标识符，不加引号）
  const funcs = rec.funcs.map(f => {
    const id = rec.locals.get(f.name);
    const params = f.params.join(',');
    const scope = new Set(f.params);
    return `${q(id)}: function (${params}) { ${genBody(f.body, rec, target, locIndex, false, scope)} }`;
  });
  lines.push(`  funcs: {${funcs.join(',\n   ')}},`);

  // 实时表达式 thunk
  const live = [];
  for (const stmt of rec.ast.body) {
    if (stmt.kind === 'export-live') {
      live.push([rec.locals.get(stmt.name), genExpr(stmt.value, rec, target, locIndex), locIndex(stmt.loc)]);
    }
  }
  lines.push(`  live: {${live
    .map(([id, expr, loc]) => `${q(id)}: { thunk: function () { return ${expr}; }, loc: ${loc} }`)
    .join(',\n   ')}},`);

  lines.push(`  setup: function () {`);
  lines.push(genBody(rec.ast.body, rec, target, locIndex, true));
  lines.push(`  }`);
  lines.push(`}`);
  return lines.join('\n');
}

function genBody(body, rec, target, locIndex, isSetup = false, scope = new Set()) {
  return body.map(stmt => genStmt(stmt, rec, target, locIndex, isSetup, scope)).filter(Boolean).join('\n');
}

function genStmt(stmt, rec, target, locIndex, isSetup, scope) {
  const L = locIndex(stmt.loc);
  switch (stmt.kind) {
    case 'import':
    case 'reexport':
    case 'reexport-star':
    case 'await':
      return `// ${stmt.kind} @${L}`;
    case 'empty':
      return '';
    case 'let':
      return stmt.value
        ? `let ${stmt.name} = ${genExpr(stmt.value, rec, target, locIndex, scope)};`
        : `let ${stmt.name};`;
    case 'export-plain':
      return `this.write(${q(rec.locals.get(stmt.name))}, ${genExpr(stmt.value, rec, target, locIndex, scope)}, ${L});`;
    case 'export-decl':
      return `this.declareOnly(${q(rec.locals.get(stmt.name))}, ${L});`;
    case 'export-live':
      return `this.markLive(${q(rec.locals.get(stmt.name))}, ${L});`;
    case 'init':
      if (stmt.target.kind === 'ident') {
        const id = rec.locals.get(stmt.target.name);
        return `this.write(${q(id)}, ${genExpr(stmt.value, rec, target, locIndex, scope)}, ${L});`;
      }
      return `${genExpr(stmt.target.object, rec, target, locIndex, scope)}[${q(stmt.target.property)}] = `
        + `${genExpr(stmt.value, rec, target, locIndex, scope)}; this.hostWrite(${q(stmt.target.property)}, ${L});`;
    case 'assign':
      if (stmt.target.kind === 'ident') {
        const id = rec.locals.get(stmt.target.name);
        return `this.assign(${q(id)}, ${genExpr(stmt.value, rec, target, locIndex, scope)}, ${L});`;
      }
      return `${genExpr(stmt.target.object, rec, target, locIndex, scope)}[${q(stmt.target.property)}] = `
        + `${genExpr(stmt.value, rec, target, locIndex, scope)}; this.hostWrite(${q(stmt.target.property)}, ${L});`;
    case 'register':
      return `this.register(${genExpr(stmt.expr, rec, target, locIndex, scope)}, ${L});`;
    case 'func':
      return `// hoisted func ${stmt.name} @${L}`;
    case 'if':
      return `if (${genExpr(stmt.test, rec, target, locIndex, scope)}) { ${genBody(stmt.consequent, rec, target, locIndex, false, scope)} }`
        + (stmt.alternate ? ` else { ${genBody(stmt.alternate, rec, target, locIndex, false, scope)} }` : '');
    case 'return':
      return stmt.arg ? `return ${genExpr(stmt.arg, rec, target, locIndex, scope)};` : 'return;';
    case 'expr':
      return `${genExpr(stmt.expr, rec, target, locIndex, scope)};`;
    default:
      return `// unhandled ${stmt.kind}`;
  }
}

function genExpr(expr, rec, target, locIndex, scope = new Set()) {
  switch (expr.kind) {
    case 'literal':
      return JSON.stringify(expr.value);
    case 'ident': {
      if (expr.name === 'host') return 'this.host';
      if (scope.has(expr.name)) return expr.name; // 函数参数/局部变量：裸标识符
      const id = rec.locals.get(expr.name);
      if (!id) return q(expr.name); // 交给运行时宿主全局
      return `(this.read(${q(id)}, ${locIndex(expr.loc)}))`;
    }
    case 'read':
      return genExpr(expr.arg, rec, target, locIndex, scope);
    case 'unary':
      return `(${expr.op}${genExpr(expr.arg, rec, target, locIndex, scope)})`;
    case 'binary':
      return `(${genExpr(expr.left, rec, target, locIndex, scope)} ${expr.op} ${genExpr(expr.right, rec, target, locIndex, scope)})`;
    case 'member':
      return `${genExpr(expr.object, rec, target, locIndex, scope)}[${q(expr.property)}]`;
    case 'call':
      return `${genExpr(expr.callee, rec, target, locIndex, scope)}(${expr.args.map(a => genExpr(a, rec, target, locIndex, scope)).join(', ')})`;
    default:
      throw new Error('genExpr 未处理 ' + expr.kind);
  }
}
