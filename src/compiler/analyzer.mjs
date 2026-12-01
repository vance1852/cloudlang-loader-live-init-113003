// 静态分析：绑定图、静态/按需依赖、SCC 成环、按入口的抽象执行。
//
// 三类要区分的情形（全部追到实际读取位置）：
//   cycle-info  声明可成环：import 图里的 SCC，函数提升等声明环合法；
//   tdz-read    执行读取尚未赋值：初始化期实际读到 uninit/tdz 单元；
//   async-block 异步加载根本无法继续：初始化期触到 await 边（互相 await、
//               初始化期读按需命名空间、自反 await）。

export class BuildError extends Error {
  constructor(message, loc) {
    super(loc ? `${loc.file}:${loc.line}:${loc.col}: ${message}` : message);
    this.name = 'BuildError';
    this.loc = loc ?? null;
  }
}

export function analyze(program, entrySpecs) {
  const mods = new Map(); // name -> module record
  const faults = [];
  const events = []; // 静态期可观测动作（写入/注册/宿主写）

  function addFault(kind, entry, loc, message, extra = {}) {
    const f = { kind, entry, loc, message, ...extra };
    if (!faults.some(x => x.kind === f.kind && x.entry === f.entry
      && x.loc?.file === loc?.file && x.loc?.line === loc?.line
      && JSON.stringify(x.chain || []) === JSON.stringify(f.chain || []))) {
      faults.push(f);
    }
  }

  // ---------- 1. 绑定 ----------
  for (const mod of program.modules) {
    mods.set(mod.name, {
      name: mod.name,
      target: mod.target,
      ast: mod,
      locals: new Map(),       // 本地名（含 import/lazy 别名）-> cellId
      exports: new Map(),      // 导出名 -> cellId
      imports: [],             // {names, source}
      lazyEdges: [],           // await 声明的按需模块
      staticDeps: new Set(),
      lazyDeps: new Set(),
      funcs: [],
    });
  }

  let cellSeq = 0;
  const cells = new Map(); // cellId -> cell record
  function newCell(modName, name, kind, loc) {
    const id = `c${cellSeq++}`;
    cells.set(id, { id, mod: modName, name, kind, loc, state: 'uninit' });
    return id;
  }

  for (const mod of program.modules) {
    const rec = mods.get(mod.name);
    const declareLocal = (name, kind, loc) => {
      if (rec.locals.has(name)) throw new BuildError(`模块 ${mod.name} 中绑定 ${name} 重复声明`, loc);
      const id = newCell(mod.name, name, kind, loc);
      rec.locals.set(name, id);
      return id;
    };

    for (const stmt of mod.body) {
      switch (stmt.kind) {
        case 'import':
          stmt.names.forEach(n => declareLocal(n.local, 'import', stmt.loc));
          rec.imports.push(stmt);
          break;
        case 'await':
          for (const src of stmt.sources) {
            if (!mods.has(src)) throw new BuildError(`await 的模块 ${src} 不存在`, stmt.loc);
            rec.lazyEdges.push({ source: src, loc: stmt.loc });
            // 按需模块在本地以模块名为命名空间绑定（惰性单元）
            if (rec.locals.has(src)) throw new BuildError(`按需模块名 ${src} 与本地绑定冲突`, stmt.loc);
            const id = newCell(mod.name, src, 'lazy', stmt.loc);
            cells.get(id).lazySource = src;
            rec.locals.set(src, id);
          }
          break;
        case 'func': {
          const id = declareLocal(stmt.name, 'func', stmt.loc);
          if (stmt.exported) {
            if (rec.exports.has(stmt.name)) throw new BuildError(`模块 ${mod.name} 导出 ${stmt.name} 重复`, stmt.loc);
            rec.exports.set(stmt.name, id);
          }
          rec.funcs.push(stmt);
          break;
        }
        case 'let':
          declareLocal(stmt.name, 'let', stmt.loc);
          break;
        case 'export-live':
        case 'export-plain':
        case 'export-decl': {
          const id = declareLocal(stmt.name,
            stmt.kind === 'export-live' ? 'live' : 'plain', stmt.loc);
          if (rec.exports.has(stmt.name)) throw new BuildError(`模块 ${mod.name} 导出 ${stmt.name} 重复`, stmt.loc);
          rec.exports.set(stmt.name, id);
          break;
        }
        default:
          break;
      }
    }
  }

  // ---------- 2. 解析 import / 再导出，建依赖边 ----------
  for (const mod of program.modules) {
    const rec = mods.get(mod.name);
    for (const imp of rec.imports) {
      const src = mods.get(imp.source);
      if (!src) throw new BuildError(`import 的模块 ${imp.source} 不存在`, imp.loc);
      rec.staticDeps.add(imp.source);
      for (const n of imp.names) {
        const localId = rec.locals.get(n.local);
        if (!src.exports.has(n.exported)) {
          throw new BuildError(`模块 ${imp.source} 没有导出 ${n.exported}（${mod.name} 引用）`, imp.loc);
        }
        cells.get(localId).kind = 'import';
        cells.get(localId).aliasOf = src.exports.get(n.exported);
      }
    }
    for (const stmt of mod.body) {
      if (stmt.kind === 'reexport') {
        const src = mods.get(stmt.source);
        if (!src) throw new BuildError(`再导出源模块 ${stmt.source} 不存在`, stmt.loc);
        rec.staticDeps.add(stmt.source);
        for (const n of stmt.names) {
          if (!src.exports.has(n)) throw new BuildError(`模块 ${stmt.source} 没有导出 ${n}`, stmt.loc);
          if (rec.exports.has(n)) throw new BuildError(`模块 ${mod.name} 导出 ${n} 重复`, stmt.loc);
          rec.exports.set(n, src.exports.get(n)); // 直接别名到远端单元
        }
      } else if (stmt.kind === 'reexport-star') {
        const src = mods.get(stmt.source);
        if (!src) throw new BuildError(`再导出源模块 ${stmt.source} 不存在`, stmt.loc);
        rec.staticDeps.add(stmt.source);
        rec.starReexport = stmt.source;
      }
    }
    for (const edge of rec.lazyEdges) rec.lazyDeps.add(edge.source);
  }

  // ---------- 3. SCC（静态 import 图上的声明环） ----------
  const cycles = tarjan(mods);
  for (const comp of cycles) {
    const loc = mods.get(comp[0]).ast.loc;
    addFault('cycle-info', null, loc,
      `静态依赖存在成环：${comp.join(' -> ')}（声明可成环，是否可发版取决于初始化读取）`,
      { chain: comp });
  }

  // ---------- 4. 按入口抽象执行 ----------
  const entries = entrySpecs.map(spec => {
    if (!mods.has(spec.root)) throw new BuildError(`入口 ${spec.id} 的根模块 ${spec.root} 不存在`);
    return { ...spec };
  });

  for (const entry of entries) {
    const evaluator = new Evaluator(entry, mods, cells, addFault, events, cycles);
    try {
      evaluator.runEntry();
    } catch (err) {
      if (!(err instanceof HaltFault)) throw err;
      // 已记录具体 tdz-read / async-block 故障，跳过该入口后续执行
    }
  }

  return {
    mods,
    cells,
    cycles,
    faults,
    events,
    entries,
  };
}

// ---- Tarjan：输出含环 SCC 的模块组 ----
function tarjan(mods) {
  let index = 0;
  const idx = new Map(), low = new Map(), onStack = new Set(), stack = [];
  const out = [];

  function strong(v) {
    idx.set(v, index); low.set(v, index); index++;
    stack.push(v); onStack.add(v);
    for (const w of mods.get(v).staticDeps) {
      if (!idx.has(w)) { strong(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      for (;;) {
        const w = stack.pop(); onStack.delete(w); comp.push(w);
        if (w === v) break;
      }
      const selfEdge = mods.get(v).staticDeps.has(v);
      if (comp.length > 1 || selfEdge) out.push(comp.sort());
    }
  }
  for (const name of mods.keys()) if (!idx.has(name)) strong(name);
  return out;
}

const OPAQUE = Symbol('opaque'); // 宿主对象属性等无法静态求值的值

class Evaluator {
  constructor(entry, mods, cells, addFault, events, cycles) {
    this.entry = entry;
    this.mods = mods;
    this.cells = cells;
    this.addFault = addFault;
    this.events = events;
    this.cycles = cycles;
    this.moduleState = new Map(); // unready | initializing | ready
    this.values = new Map();     // cellId -> 运行值
    this.funcs = new Map();      // cellId -> 函数 AST
    this.hostObjects = new Map(); // modName -> 宿主对象
    this.liveThunks = new Map(); // cellId -> 实时表达式
    this.returnSignal = Symbol('return');
    for (const name of mods.keys()) this.moduleState.set(name, 'unready');
    for (const [id, cell] of cells) {
      cell.state = 'uninit';
      if (cell.kind === 'func') {
        cell.state = 'ready';
        this.funcs.set(id, mods.get(cell.mod).funcs.find(f => f.name === cell.name));
        this.values.set(id, { __func: true, id, mod: cell.mod });
      }
    }
  }

  runEntry() {
    // 入口可达集合（静态边 + 按需边都纳入，互相 await 才能闭合判定）
    const reachable = new Set();
    const walk = n => {
      if (reachable.has(n)) return;
      reachable.add(n);
      const rec = this.mods.get(n);
      rec.staticDeps.forEach(walk);
      rec.lazyDeps.forEach(walk);
    };
    walk(this.entry.root);
    this.reachable = reachable;
    for (const name of reachable) this.detectLazyCycle(name, [], reachable);
    this.ensureModule(this.entry.root, []);
  }

  // 互相 await / 自反 await：静态图上先判定，异步边根本无法闭合
  detectLazyCycle(name, chain, reachable) {
    const rec = this.mods.get(name);
    for (const dep of rec.lazyDeps) {
      if (!reachable.has(dep)) continue;
      const at = rec.lazyEdges.find(e => e.source === dep)?.loc ?? rec.ast.loc;
      if (dep === name || chain.includes(dep)) {
        // 同一对模块的互相 await 只报一次（按无序对去重）
        const pair = [name, dep].sort().join('<->');
        const key = `mutual:${pair}`;
        this._lazyReported ??= new Set();
        if (this._lazyReported.has(key)) continue;
        this._lazyReported.add(key);
        this.addFault('async-block', this.entry.id, at,
          `按需模块 ${name} 与 ${dep} 互相 await，异步加载无法闭合`,
          { chain: [...chain, name, dep], blockedBy: dep });
        continue;
      }
      this.detectLazyCycle(dep, [...chain, name], reachable);
    }
  }

  resolveExport(modName, exportName) {
    const rec = this.mods.get(modName);
    if (rec.exports.has(exportName)) return rec.exports.get(exportName);
    if (rec.starReexport) return this.resolveExport(rec.starReexport, exportName);
    return null;
  }

  ensureModule(name, chain) {
    const state = this.moduleState.get(name);
    if (state === 'ready') return;
    if (state === 'initializing') return; // 环：交给 TDZ 规则裁决具体读取
    const rec = this.mods.get(name);
    this.moduleState.set(name, 'initializing');
    for (const dep of rec.staticDeps) this.ensureModule(dep, [...chain, name]);
    this.execInit(name);
    this.moduleState.set(name, 'ready');
  }

  execInit(modName) {
    const rec = this.mods.get(modName);
    for (const stmt of rec.ast.body) this.execStmt(stmt, rec, modName);
  }

  lookupLocal(rec, name) {
    return rec.locals.has(name) ? rec.locals.get(name) : null;
  }

  // 读取一个单元（import/live 都解析到真实远端单元）
  readCell(cellId, loc, modName, chain, viaLazy = false) {
    let guard = 0;
    let cell = this.cells.get(cellId);
    while (cell.kind === 'import' && cell.aliasOf && guard++ < 1000) {
      cellId = cell.aliasOf;
      cell = this.cells.get(cellId);
    }

    if (cell.kind === 'lazy') {
      // 初始化期读取按需命名空间：异步边阻断
      const dep = cell.lazySource ?? cell.mod;
      this.addFault('async-block', this.entry.id, loc,
        `模块 ${modName} 在初始化期读取按需模块 ${dep}，异步加载尚未就绪，无法继续`,
        { chain: [...chain, modName, dep], blockedBy: dep });
      throw new HaltFault();
    }
    if (cell.kind === 'func') {
      // 函数提升：即使所在模块仍在初始化，函数本身已可用（声明环合法的原因）
      return this.values.get(cell.id);
    }
    if (cell.kind === 'live') {
      // 实时引用：消费时才求值，读到的是当前真实值
      const thunk = this.liveThunks.get(cell.id);
      if (!thunk) {
        this.addFault('tdz-read', this.entry.id, loc,
          `模块 ${modName} 读取实时绑定 ${cell.mod}.${cell.name}，但它没有取值表达式`,
          { chain: [...chain, modName], readAt: loc, writeAt: cell.loc, binding: `${cell.mod}.${cell.name}` });
        throw new HaltFault();
      }
      return this.eval(thunk.expr, thunk.rec, thunk.modName, thunk.chain);
    }
    if (cell.state === 'uninit' || cell.state === 'tdz') {
      const write = this.events.find(e => e.type === 'write' && e.cell === cell.id
        && e.entry === this.entry.id && e.phase === 'init');
      this.addFault('tdz-read', this.entry.id, loc,
        `模块 ${modName} 读取 ${cell.mod}.${cell.name} 时该绑定尚未赋值（TDZ）`,
        {
          chain: [...chain, modName],
          readAt: loc,
          writeAt: write?.loc ?? cell.loc,
          binding: `${cell.mod}.${cell.name}`,
        });
      throw new HaltFault();
    }
    return this.values.get(cellId);
  }

  eval(expr, rec, modName, chain) {
    switch (expr.kind) {
      case 'literal':
        return expr.value;
      case 'ident': {
        if (this._scope && this._scope.has(expr.name)) return this._scope.get(expr.name);
        const id = this.lookupLocal(rec, expr.name);
        if (id === null) {
          // 未声明名按不透明宿主全局处理
          if (expr.name === 'host') return OPAQUE;
          throw new BuildError(`模块 ${modName} 中未声明的绑定 ${expr.name}`, expr.loc);
        }
        return this.readCell(id, expr.loc, modName, chain);
      }
      case 'read':
        return this.eval(expr.arg, rec, modName, chain);
      case 'unary': {
        const v = this.eval(expr.arg, rec, modName, chain);
        if (v === OPAQUE) return OPAQUE;
        return expr.op === '!' ? !v : -v;
      }
      case 'binary': {
        const l = this.eval(expr.left, rec, modName, chain);
        const r = this.eval(expr.right, rec, modName, chain);
        if (l === OPAQUE || r === OPAQUE) return OPAQUE;
        switch (expr.op) {
          case '+': return l + r;
          case '-': return l - r;
          case '*': return l * r;
          case '/': return l / r;
          case '==': return l === r;
          case '!=': return l !== r;
          case '<': return l < r;
          case '>': return l > r;
          case '<=': return l <= r;
          case '>=': return l >= r;
          case '&&': return l && r;
          case '||': return l || r;
          default: throw new BuildError(`不支持的运算符 ${expr.op}`, expr.loc);
        }
      }
      case 'member': {
        const obj = this.eval(expr.object, rec, modName, chain);
        if (obj === OPAQUE) return OPAQUE;
        if (obj && obj.__lazy) {
          // 初始化期触碰按需命名空间
          this.addFault('async-block', this.entry.id, expr.loc,
            `模块 ${modName} 在初始化期经由按需模块 ${obj.mod} 读取 ${expr.property}，异步边未就绪`,
            { chain: [...chain, modName, obj.mod], blockedBy: obj.mod });
          throw new HaltFault();
        }
        if (obj === null || obj === undefined) {
          throw new BuildError(`对空值取属性 ${expr.property}`, expr.loc);
        }
        if (typeof obj === 'object' && expr.property in obj) return obj[expr.property];
        return OPAQUE;
      }
      case 'call': {
        const fn = this.eval(expr.callee, rec, modName, chain);
        if (fn === OPAQUE) {
          // 宿主函数：参数仍求值，结果不透明
          for (const a of expr.args) this.eval(a, rec, modName, chain);
          return OPAQUE;
        }
        if (typeof fn !== 'object' || !fn.__func) {
          throw new BuildError('调用目标不是函数', expr.loc);
        }
        return this.callFunc(fn, expr.args, rec, modName, chain);
      }
      default:
        throw new BuildError(`不支持的表达式 ${expr.kind}`, expr.loc);
    }
  }

  callFunc(fn, argExprs, callerRec, callerMod, chain) {
    const fnRec = this.mods.get(fn.mod);
    const ast = this.funcs.get(fn.id);
    const args = argExprs.map(a => this.eval(a, callerRec, callerMod, chain));
    const scope = new Map(ast.params.map((p, i) => [p, args[i] ?? OPAQUE]));
    const prev = this._scope;
    this._scope = scope;
    try {
      for (const stmt of ast.body) {
        const signal = this.execStmt(stmt, fnRec, fn.mod, chain, scope);
        if (signal === this.returnSignal) return this.returnValue;
      }
      return OPAQUE;
    } finally {
      this._scope = prev;
    }
  }

  execStmt(stmt, rec, modName, chain = [], scope = null) {
    const localOf = name => (scope && scope.has(name) ? `scope:${name}` : this.lookupLocal(rec, name));

    switch (stmt.kind) {
      case 'let': {
        if (scope) { scope.set(stmt.name, stmt.value ? this.eval(stmt.value, rec, modName, chain) : OPAQUE); break; }
        const id = rec.locals.get(stmt.name);
        if (stmt.value) this.writeCell(id, this.eval(stmt.value, rec, modName, chain), stmt, modName);
        break;
      }
      case 'init':
      case 'assign': {
        const value = this.eval(stmt.value, rec, modName, chain);
        if (stmt.target.kind === 'ident') {
          const id = localOf(stmt.target.name);
          if (id === null || id === undefined) throw new BuildError(`赋值目标 ${stmt.target.name} 未声明`, stmt.loc);
          if (typeof id === 'string' && id.startsWith('scope:')) scope.set(stmt.target.name, value);
          else this.writeCell(id, value, stmt, modName);
        } else {
          // 对象属性写：host.x = ... 与模块对象宿主写
          this.writeMember(stmt.target, value, rec, modName, chain, stmt.loc);
        }
        break;
      }
      case 'export-plain': {
        const id = rec.locals.get(stmt.name);
        this.writeCell(id, this.eval(stmt.value, rec, modName, chain), stmt, modName);
        break;
      }
      case 'export-live':
        // 实时导出不在初始化期求值表达式；记录 thunk，读取时再算
        this.liveThunks ??= new Map();
        this.liveThunks.set(rec.locals.get(stmt.name), { expr: stmt.value, rec, modName, chain });
        break;
      case 'export-decl':
        break; // 仅声明，等待 init 写入
      case 'register': {
        const label = this.eval(stmt.expr, rec, modName, chain);
        this.events.push({
          type: 'register', entry: this.entry.id, mod: modName,
          label: label === OPAQUE ? null : label, loc: stmt.loc, phase: 'init',
        });
        break;
      }
      case 'if': {
        const test = this.eval(stmt.test, rec, modName, chain);
        const branch = test ? stmt.consequent : stmt.alternate;
        if (!branch) break;
        for (const s of branch) {
          const sig = this.execStmt(s, rec, modName, chain, scope);
          if (sig === this.returnSignal) return sig;
        }
        break;
      }
      case 'return':
        this.returnValue = stmt.arg ? this.eval(stmt.arg, rec, modName, chain) : OPAQUE;
        return this.returnSignal;
      case 'func':
      case 'import':
      case 'await':
      case 'reexport':
      case 'reexport-star':
      case 'empty':
      case 'expr':
        if (stmt.kind === 'expr') this.eval(stmt.expr, rec, modName, chain);
        break;
      default:
        throw new BuildError(`不支持的语句 ${stmt.kind}`, stmt.loc);
    }
  }

  writeCell(cellId, value, stmt, modName) {
    let guard = 0;
    let cell = this.cells.get(cellId);
    while (cell.kind === 'import' && cell.aliasOf && guard++ < 1000) {
      cellId = cell.aliasOf;
      cell = this.cells.get(cellId);
    }
    cell.state = 'ready';
    this.values.set(cell.id, value);
    this.events.push({
      type: 'write', entry: this.entry.id, mod: modName, cell: cell.id,
      binding: `${cell.mod}.${cell.name}`, value: value === OPAQUE ? null : value,
      loc: stmt.loc, phase: 'init',
    });
  }

  writeMember(target, value, rec, modName, chain, loc) {
    // 形如 host.prop（或某宿主对象.prop）
    const objExpr = target.object;
    let obj;
    if (objExpr.kind === 'ident' && objExpr.name === 'host') {
      obj = this.hostObjects.get('__host__') ?? (() => {
        const h = {}; this.hostObjects.set('__host__', h); return h;
      })();
    } else {
      obj = this.eval(objExpr, rec, modName, chain);
    }
    if (obj === OPAQUE) {
      this.events.push({
        type: 'hostwrite', entry: this.entry.id, mod: modName,
        property: target.property, loc, phase: 'init',
      });
      return;
    }
    obj[target.property] = value;
    this.events.push({
      type: 'hostwrite', entry: this.entry.id, mod: modName,
      property: target.property, loc, phase: 'init',
    });
  }
}

class HaltFault extends Error {
  constructor() { super('halt'); this.name = 'HaltFault'; }
}
