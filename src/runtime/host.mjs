// 加载宿主：接收离线包，模拟模块就绪与调用记录。
//
// 作用域规则：
//   - BundleLoader 按路径登记产物身份（SHA-256）；同路径重开必须身份一致，
//     且产物在新实例作用域中重新执行（实例不共享注册状态）；
//   - 一个 LoadInstance 内模块只初始化一次、register 只产生一次，第二入口或
//     延迟载入不会重复；
//   - 按需模块经 host.markReady 显式就绪后才能读取；初始化期触边直接失败；
//   - 所有写入/观测/注册/阻断进入 timeline，可按绑定与阶段查询。

import { createHash } from 'node:crypto';

export class BundleError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'BundleError';
    this.code = code;
    Object.assign(this, detail);
  }
}

export class BundleLoader {
  constructor() {
    this.ledger = new Map(); // path -> { hash, target }
  }

  // 登记或核对同路径产物；返回产物对象
  admit(path, bundle, code) {
    // 规范哈希：剥掉打包时写入的 __hash 行后重算，避免自引用（兼容任意空白）
    const canonical = code.replace(/[ \t]*__hash:\s*"[0-9a-f]+",?\r?\n?/, '');
    const hash = createHash('sha256').update(canonical).digest('hex');
    if (bundle.__hash !== hash) {
      throw new BundleError('identity-mismatch', `产物自报哈希与重算结果不符：${path}`);
    }
    const known = this.ledger.get(path);
    if (known) {
      if (known.hash !== hash) {
        throw new BundleError('identity-changed',
          `同路径 ${path} 的产物身份发生变化：${known.hash.slice(0, 10)} -> ${hash.slice(0, 10)}`);
      }
    } else {
      this.ledger.set(path, { hash, target: bundle.target });
    }
    return { bundle, hash, path };
  }

  openInstance(path, bundle, code, options = {}) {
    const admitted = this.admit(path, bundle, code);
    return new LoadInstance(admitted.bundle, { path: admitted.path, hash: admitted.hash }, options);
  }
}

class RuntimeApi {
  constructor(instance, modName) {
    this.$$ = this;
    this.instance = instance;
    this.modName = modName;
    this.host = instance.hostObject;
  }

  // 单元读取：import 别名在 ensure 阶段已压平为真实单元
  read(cellId, locIdx) {
    return this.instance.readCell(this.modName, cellId, locIdx);
  }
  write(cellId, value, locIdx) {
    this.instance.writeCell(this.modName, cellId, value, locIdx, 'init-write');
  }
  assign(cellId, value, locIdx) {
    this.instance.writeCell(this.modName, cellId, value, locIdx, 'reassign');
  }
  declareOnly(cellId, locIdx) {
    this.instance.declareOnly(this.modName, cellId, locIdx);
  }
  markLive(cellId, locIdx) {
    this.instance.markLive(this.modName, cellId, locIdx);
  }
  register(label, locIdx) {
    this.instance.register(this.modName, label, locIdx);
  }
  hostWrite(property, locIdx) {
    this.instance.hostWrite(this.modName, property, locIdx);
  }
}

export class LoadInstance {
  constructor(bundle, identity, options = {}) {
    this.bundle = bundle;
    this.identity = identity;
    this.id = options.id ?? `inst-${Math.random().toString(36).slice(2, 8)}`;
    this.timeline = [];
    this.moduleState = new Map(); // unready | initializing | ready
    this.cellState = new Map();   // id -> uninit | live | ready
    this.cellValue = new Map();
    this.aliases = new Map();     // import cell -> real cell
    this.lazyCells = new Map();   // `${modName}:${cellId}` -> {mod, loc, ns}
    this.hostObject = options.host ?? {};
    this.readyOverrides = new Set(options.preReady ?? []);
    this.blockedEntries = new Set();
    this.entryNamespaces = new Map();

    for (const id of Object.keys(bundle.cells)) {
      this.cellState.set(id, bundle.cells[id].kind === 'func' ? 'ready' : 'uninit');
    }
    for (const [name, mod] of Object.entries(bundle.modules)) {
      this.moduleState.set(name, 'unready');
      for (const [from, to] of mod.aliases) this.aliases.set(from, to);
      for (const [cellId, source, loc] of mod.lazy) {
        this.lazyCells.set(`${name}:${cellId}`, { mod: source, loc, ns: null });
      }
    }
    this.trace('instance-open', { identity: identity.hash.slice(0, 10), target: bundle.target });
  }

  loc(idx) { return this.bundle.locs[idx]; }

  trace(phase, detail = {}) {
    this.timeline.push({ seq: this.timeline.length, instance: this.id, phase, at: new Date().toISOString(), ...detail });
  }

  realCell(id) {
    let guard = 0;
    while (this.aliases.has(id) && guard++ < 1000) id = this.aliases.get(id);
    return id;
  }

  readCell(modName, cellId, locIdx) {
    const real = this.realCell(cellId);
    const meta = this.bundle.cells[real];

    const lazyKey = `${modName}:${cellId}`;
    if (this.lazyCells.has(lazyKey)) {
      const lazy = this.lazyCells.get(lazyKey);
      const state = this.moduleState.get(lazy.mod);
      if (state !== 'ready') {
        this.trace('async-blocked', { mod: modName, loc: locIdx, blockedBy: lazy.mod, binding: meta.name });
        throw new BundleError('async-block',
          `${this.loc(locIdx)}：按需模块 ${lazy.mod} 尚未就绪，读取无法继续`,
          { loc: this.loc(locIdx), blockedBy: lazy.mod, phase: 'init' });
      }
      return lazy.ns ??= this.buildNamespace(lazy.mod);
    }

    const state = this.cellState.get(real);
    if (meta.kind === 'func') {
      // 提升的函数：返回绑定到所属模块 API 的闭包
      this.trace('observe', { mod: modName, cell: real, binding: `${meta.mod}.${meta.name}`, loc: locIdx, mode: 'func' });
      const fn = this.bundle.modules[meta.mod].funcs[real];
      this._bound ??= new Map();
      if (!this._bound.has(real)) this._bound.set(real, fn.bind(this.apiFor(meta.mod)));
      return this._bound.get(real);
    }
    if (state === 'live') {
      this.trace('observe', { mod: modName, cell: real, binding: `${meta.mod}.${meta.name}`, loc: locIdx, mode: 'live' });
      const mod = this.bundle.modules[meta.mod];
      return mod.live[real].thunk.call(this.apiFor(meta.mod));
    }
    if (state === 'uninit') {
      this.trace('tdz-blocked', { mod: modName, cell: real, binding: `${meta.mod}.${meta.name}`, loc: locIdx });
      throw new BundleError('tdz-read',
        `${this.loc(locIdx)}：读取 ${meta.mod}.${meta.name} 时它尚未赋值`,
        { loc: this.loc(locIdx), binding: `${meta.mod}.${meta.name}`, phase: this.moduleState.get(modName) === 'initializing' ? 'init' : 'invoke' });
    }
    this.trace('observe', { mod: modName, cell: real, binding: `${meta.mod}.${meta.name}`, loc: locIdx, mode: 'snapshot' });
    return this.cellValue.get(real);
  }

  writeCell(modName, cellId, value, locIdx, phase) {
    const real = this.realCell(cellId);
    this.cellState.set(real, 'ready');
    this.cellValue.set(real, value);
    this.trace('write', {
      mod: modName, cell: real, binding: `${this.bundle.cells[real].mod}.${this.bundle.cells[real].name}`,
      value: safeValue(value), loc: locIdx, phase,
    });
  }

  declareOnly(modName, cellId, locIdx) {
    this.trace('declare', { mod: modName, cell: this.realCell(cellId), loc: locIdx });
  }

  markLive(modName, cellId, locIdx) {
    this.cellState.set(this.realCell(cellId), 'live');
    this.trace('declare-live', { mod: modName, cell: this.realCell(cellId), loc: locIdx });
  }

  register(modName, label, locIdx) {
    // 同一实例内每模块注册只允许一次（setup 去重已保证，这里再守一道）
    const key = `${modName}`;
    if (this.moduleState.get(modName) === 'ready') {
      throw new BundleError('double-register', `模块 ${modName} 的 register 被重复执行`, { loc: this.loc(locIdx) });
    }
    this.trace('register', { mod: modName, label: safeValue(label), loc: locIdx });
  }

  hostWrite(modName, property, locIdx) {
    this.trace('host-write', { mod: modName, property, loc: locIdx });
  }

  apiFor(modName) { return new RuntimeApi(this, modName); }

  ensure(name, chain = []) {
    const state = this.moduleState.get(name);
    if (state === 'ready') return;
    if (state === 'initializing') return; // 环：继续，具体读取由 TDZ/live 规则裁决
    const mod = this.bundle.modules[name];
    this.moduleState.set(name, 'initializing');
    this.trace('module-enter', { mod: name, chain });
    for (const dep of mod.staticDeps) this.ensure(dep, [...chain, name]);
    mod.setup.call(this.apiFor(name));
    this.moduleState.set(name, 'ready');
    this.trace('module-ready', { mod: name });
  }

  // 按需模块就绪（宿主模拟异步加载完成）
  markReady(modName) {
    if (!this.bundle.modules[modName]) throw new BundleError('no-such-module', `未知按需模块 ${modName}`);
    this.ensure(modName, []);
    this.readyOverrides.add(modName);
    for (const [key, lazy] of this.lazyCells) {
      if (lazy.mod === modName) {
        const owner = key.split(':')[0];
        lazy.ns ??= this.buildNamespace(modName, owner);
      }
    }
    this.trace('lazy-ready', { mod: modName });
  }

  buildNamespace(modName, ownerForLazy = null) {
    const mod = this.bundle.modules[modName];
    const getterCapable = this.bundle.getterCapable;
    const define = (obj, exportName, cellId) => {
      const real = this.realCell(cellId);
      if (getterCapable) {
        Object.defineProperty(obj, exportName, {
          enumerable: true,
          get: () => this.readCell(ownerForLazy ?? modName, real, mod.loc),
        });
      } else {
        // legacy：一次取值（链接器已保证该面上无实时绑定）
        Object.defineProperty(obj, exportName, {
          enumerable: true,
          value: this.readCell(ownerForLazy ?? modName, real, mod.loc),
          writable: false,
        });
      }
    };
    const ns = { __module: modName };
    for (const [exportName, cellId] of Object.entries(mod.exports)) define(ns, exportName, cellId);
    if (mod.starReexport) {
      const star = this.buildNamespace(mod.starReexport);
      for (const k of Object.keys(star)) if (!(k in ns)) ns[k] = star[k];
    }
    return ns;
  }

  // 装载入口；被目标端裁决拒绝的入口直接拒绝并指明原因
  loadEntry(entryId, reportLookup) {
    const entry = this.bundle.entries[entryId];
    if (!entry) throw new BundleError('no-such-entry', `入口 ${entryId} 不在产物内`);
    if (entry.blocked) {
      const reason = reportLookup?.(this.bundle.target, entryId);
      this.blockedEntries.add(entryId);
      this.trace('entry-refused', { entry: entryId, root: entry.root, reason: reason?.[0]?.code });
      throw new BundleError('entry-blocked',
        `入口 ${entryId} 在目标 ${this.bundle.target} 被拒绝：${reason?.map(r => r.code).join(', ') ?? '链接裁决'}`,
        { reasons: reason ?? [] });
    }
    this.trace('entry-load', { entry: entryId, root: entry.root });
    this.ensure(entry.root, []);
    const ns = this.buildNamespace(entry.root);
    this.entryNamespaces.set(entryId, ns);
    this.trace('entry-loaded', { entry: entryId, root: entry.root });
    return ns;
  }

  // 入口调用记录（宿主侧业务调用）
  invoke(entryId, fnName, args = []) {
    const ns = this.entryNamespaces.get(entryId);
    if (!ns) throw new BundleError('entry-not-loaded', `入口 ${entryId} 尚未装载`);
    const fn = ns[fnName];
    if (typeof fn !== 'function') throw new BundleError('no-such-export', `入口 ${entryId} 没有可调用导出 ${fnName}`);
    this.trace('invoke', { entry: entryId, fn: fnName, args: args.map(safeValue) });
    const result = fn(...args);
    this.trace('invoke-return', { entry: entryId, fn: fnName, result: safeValue(result) });
    return result;
  }

  // ---- 维护者查询 ----
  events(filter = {}) {
    return this.timeline.filter(e =>
      Object.entries(filter).every(([k, v]) => e[k] === v));
  }
  bindingEvents(binding) {
    return this.timeline.filter(e => e.binding === binding);
  }
  writesOf(binding) {
    return this.timeline.filter(e => e.phase === 'write' || e.phase === 'reassign' || e.phase === 'init-write')
      .filter(e => e.binding === binding);
  }
  blockedEdges() {
    return this.timeline.filter(e => e.phase === 'tdz-blocked' || e.phase === 'async-blocked' || e.phase === 'entry-refused');
  }
  explainValue(binding) {
    const writes = this.writesOf(binding);
    const observes = this.timeline.filter(e => e.phase === 'observe' && e.binding === binding);
    return {
      binding,
      writes: writes.map(w => ({ at: this.loc(w.loc), phase: w.phase, value: w.value, seq: w.seq })),
      observed: observes.map(o => ({ at: this.loc(o.loc), mode: o.mode, seq: o.seq })),
      current: (() => {
        const cell = Object.entries(this.bundle.cells).find(([, c]) => `${c.mod}.${c.name}` === binding);
        if (!cell) return undefined;
        return safeValue(this.cellValue.get(this.realCell(cell[0])));
      })(),
    };
  }
}

function safeValue(v) {
  if (v === undefined) return null;
  if (typeof v === 'function') return '[Function]';
  if (typeof v === 'object' && v !== null) {
    try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
  }
  return v;
}
