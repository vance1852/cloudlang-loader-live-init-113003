// 端到端测试：语言 -> 编译链接 -> 离线包 -> 宿主加载，覆盖全部需求不变量。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { pack } from '../src/compiler/pack.mjs';
import { BundleLoader, BundleError } from '../src/runtime/host.mjs';
import { tokenize } from '../src/lang/lexer.mjs';
import { parseSource } from '../src/lang/parser.mjs';

const PROG = (name) => new URL(`../programs/${name}`, import.meta.url);
async function readProg(name) { return readFile(PROG(name), 'utf8'); }
async function readCfg(name) {
  return JSON.parse(await readFile(new URL(`../programs/${name}`, import.meta.url), 'utf8'));
}

async function build(progFile, cfgFile) {
  const source = await readProg(progFile);
  const config = await readCfg(cfgFile);
  const result = pack(source, config);
  return { source, config, ...result };
}

// 从内存产物加载（不落盘），模拟宿主接收打包产物。
// 每次用唯一 data URL，避免 ESM 模块缓存让不同产物串用同一个 BUNDLE。
let dataUrlSeq = 0;
async function loadFromArtifact(artifact, manifest, { id = 't', host = {} } = {}) {
  const loader = new BundleLoader();
  // 加戳，模拟落盘产物
  const code = artifact.code.replace(
    'export const BUNDLE = {',
    `export const BUNDLE = {\n  __hash: ${JSON.stringify(artifact.hash)},`);
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${dataUrlSeq++}`;
  const mod = await import(dataUrl);
  const bundle = mod.BUNDLE;
  const reasonLookup = (target, entry) =>
    manifest.verdicts.find(v => v.target === target && v.entry === entry)?.reasons ?? [];
  const inst = loader.openInstance(`/virtual/${artifact.target}-${dataUrlSeq}.mjs`, bundle, code, { id, host });
  return { loader, inst, reasonLookup, code };
}

test('词法器支持 kebab-case 标识符但保留减法', () => {
  const toks = tokenize('a-b - c', 'x');
  assert.equal(toks.find(t => t.type === 'ident').value, 'a-b');
  assert.ok(toks.some(t => t.type === 'punct' && t.value === '-'));
  assert.ok(toks.some(t => t.type === 'ident' && t.value === 'c'));
});

test('解析器区分实时导出、普通导出、再导出、import 别名和 export func', () => {
  const prog = parseSource(`
    module a live {
      export live x = read y;
      export z = 1;
      export func f(n) { return n; }
    }
    module b live {
      import x as local from a;
      export { z } from a;
      export * from a;
    }`, 't');
  const [a, b] = prog.modules;
  assert.equal(a.body.some(s => s.kind === 'export-live'), true);
  assert.equal(a.body.find(s => s.kind === 'func').exported, true);
  const imp = b.body.find(s => s.kind === 'import');
  assert.deepEqual(imp.names, [{ exported: 'x', local: 'local' }]);
  assert.ok(b.body.some(s => s.kind === 'reexport'));
  assert.ok(b.body.some(s => s.kind === 'reexport-star'));
});

test('编译区分三类情形并追到读取位置', async () => {
  const { manifest } = await build('synth-cycle.mod', 'synth-cycle.config.json');
  const kinds = manifest.faults.map(f => f.kind);
  assert.ok(kinds.includes('cycle-info'), '声明可成环');
  const tdz = manifest.faults.find(f => f.kind === 'tdz-read');
  assert.ok(tdz, '执行读取尚未赋值');
  assert.ok(tdz.loc.line > 0 && tdz.loc.col > 0, 'TDZ 追到实际读取位置');
  assert.ok(tdz.readAt && tdz.writeAt, '同时给出读取点和写入点');

  const lazy = await build('synth-lazy.mod', 'synth-lazy.config.json');
  const asyncFaults = lazy.manifest.faults.filter(f => f.kind === 'async-block');
  assert.ok(asyncFaults.length >= 2, '初始化期触边 + 互相 await 都判异步阻断');
  assert.ok(asyncFaults.every(f => f.loc && (f.blockedBy || (f.chain && f.chain.length))),
    '异步阻断给出未就绪边或依赖链');
  // 初始化期触边的故障带具体读取位置
  const touch = asyncFaults.find(f => f.message.includes('初始化期读取'));
  assert.ok(touch && touch.loc.line > 0);
});

test('循环依赖不用空值补：TDZ 是真实错误而非 null/undefined 占位', async () => {
  const { manifest, artifacts } = await build('synth-cycle.mod', 'synth-cycle.config.json');
  const live = artifacts.find(a => a.target === 'live');
  // 产物里所有单元都有真实 cell 元数据，无占位
  const cellCount = Object.keys(JSON.parse(live.code.match(/cells: ({.*?}),\n  entries/s)[1].replace(/(\w+):/g, '"$1":'))).length;
  assert.ok(cellCount > 0);
  const verdict = manifest.verdicts.find(v => v.entry === 'eager-cycle');
  assert.equal(verdict.shippable, false);
  assert.ok(verdict.reasons.some(r => r.code === 'tdz-read'));
});

test('合法函数提升环可发版，自反环读取已就绪值成功', async () => {
  const { artifacts, manifest } = await build('synth-cycle.mod', 'synth-cycle.config.json');
  const live = artifacts.find(a => a.target === 'live');
  const { inst, reasonLookup } = await loadFromArtifact(live, manifest);
  const ns = inst.loadEntry('legal-cycle', reasonLookup);
  assert.equal(ns.pingLive, 1);
  const self = inst.loadEntry('self-cycle', reasonLookup);
  assert.equal(self.mirror, 1);
  assert.equal(self.early, 1);
});

test('实时绑定保语义：初始化后更新，live getter 跟随', async () => {
  const { artifacts, manifest } = await build('synth-livebinding.mod', 'synth-livebinding.config.json');
  const live = artifacts.find(a => a.target === 'live');
  const { inst, reasonLookup } = await loadFromArtifact(live, manifest);
  const ns = inst.loadEntry('view', reasonLookup);
  assert.equal(ns.show, 2);
  assert.equal(inst.invoke('view', 'tick', []), 3);
  assert.equal(ns.show, 3, 'getter 实时读取当前值');
  assert.equal(inst.invoke('view', 'now', []), 3);
});

test('legacy 目标一次性取值：快照冻结且链接器拒绝可观察的实时组合', async () => {
  const { artifacts, manifest } = await build('synth-live.mod', 'synth-live.config.json');
  const legacy = artifacts.find(a => a.target === 'legacy');
  const blocked = manifest.verdicts
    .filter(v => v.target === 'legacy' && !v.shippable).map(v => v.entry);
  assert.deepEqual(blocked.sort(), ['direct', 'panel']);
  const independent = manifest.verdicts.find(v => v.target === 'legacy' && v.entry === 'math-reexport');
  assert.equal(independent.shippable, true);
  assert.ok(independent.independentLoad.canLoadAlone);

  const { inst, reasonLookup } = await loadFromArtifact(legacy, manifest);
  // 被拒绝的入口抛错而不是用空值
  let blocked1;
  try { inst.loadEntry('direct', reasonLookup); } catch (e) { blocked1 = e; }
  assert.ok(blocked1 instanceof BundleError, '应抛 BundleError');
  assert.equal(blocked1.code, 'entry-blocked');
  // 可发版入口正常装载，值为初始化期快照
  const math = inst.loadEntry('math-reexport', reasonLookup);
  assert.equal(math.double, 8);
});

// 断言 fn 同步抛出指定 code 的 BundleError
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    assert.ok(e instanceof BundleError, `期望 BundleError，实际 ${e.constructor.name}`);
    assert.equal(e.code, code);
    return e;
  }
  assert.fail(`期望抛出 ${code}，但未抛错`);
}
// 断言 fn 异步/同步抛出指定 code 的 BundleError
function expectReject(fn, code) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(() => assert.fail(`期望拒绝 ${code}`), e => {
        assert.ok(e instanceof BundleError, `期望 BundleError，实际 ${e.constructor.name}`);
        assert.equal(e.code, code);
      });
    }
  } catch (e) {
    assert.ok(e instanceof BundleError, `期望 BundleError，实际 ${e.constructor.name}`);
    assert.equal(e.code, code);
    return;
  }
  assert.fail(`期望抛出 ${code}，但未抛错`);
}

test('按需导入：合法延迟使用经 markReady 后成功，初始化期触边拒绝', async () => {
  const { artifacts, manifest } = await build('synth-lazy.mod', 'synth-lazy.config.json');
  const live = artifacts.find(a => a.target === 'live');
  const { inst, reasonLookup } = await loadFromArtifact(live, manifest);
  const ns = inst.loadEntry('lazy-ok', reasonLookup);
  assert.equal(ns.probe, 5);
  // addon 尚未就绪时调用依赖它的函数 -> 异步阻断
  expectThrow(() => inst.invoke('lazy-ok', 'go', []), 'async-block');
  // 宿主模拟模块就绪
  inst.markReady('addon');
  assert.equal(inst.invoke('lazy-ok', 'go', []), 40);
  // 坏入口在加载时即被拒绝
  expectReject(() => inst.loadEntry('touch-too-soon', reasonLookup), 'entry-blocked');
  expectReject(() => inst.loadEntry('deadlock', reasonLookup), 'entry-blocked');
});

test('同一加载实例内 register 只发生一次，第二入口不重复注册', async () => {
  const { artifacts, manifest } = await build('synth-live.mod', 'synth-live.config.json');
  const live = artifacts.find(a => a.target === 'live');
  const { inst, reasonLookup } = await loadFromArtifact(live, manifest);
  inst.loadEntry('direct', reasonLookup);
  inst.loadEntry('math-reexport', reasonLookup); // 共享 osc/clock 等
  const regs = inst.events({ phase: 'register' });
  const perMod = new Map();
  for (const r of regs) perMod.set(r.mod, (perMod.get(r.mod) ?? 0) + 1);
  for (const [, count] of perMod) assert.equal(count, 1, '每模块注册恰好一次');
  // 再次装载已就绪入口也不重复注册
  const before = inst.events({ phase: 'register' }).length;
  inst.loadEntry('direct', reasonLookup);
  assert.equal(inst.events({ phase: 'register' }).length, before);
});

test('同路径重开核对产物身份：身份一致允许，变化拒绝', async () => {
  const { artifacts, manifest } = await build('synth-live.mod', 'synth-live.config.json');
  const live = artifacts.find(a => a.target === 'live');
  const loaded = await loadFromArtifact(live, manifest);
  const { code } = loaded;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#identity-${dataUrlSeq++}`;
  const { BUNDLE: bundle } = await import(dataUrl);
  const loader = new BundleLoader();
  const path = '/virtual/same.mjs';
  const first = loader.openInstance(path, bundle, code, { id: 'A' });
  // 同身份重开：新实例作用域，注册状态不共享
  const second = loader.openInstance(path, bundle, code, { id: 'B' });
  assert.notEqual(second.id, first.id);
  assert.equal(second.events({ phase: 'register' }).length, 0, '新实例无残留注册');
  // 篡改产物：哈希不符
  const tampered = code.replace('"saw"', '"corrupt"');
  expectThrow(
    () => loader.openInstance('/virtual/other.mjs', bundle, tampered, { id: 'C' }),
    'identity-mismatch');
  // 同路径换了一份自洽的新产物（重新加戳、哈希自洽，但内容身份不同）
  const modifiedCanonical = code
    .replace(/[ \t]*__hash:\s*"[0-9a-f]+",?\r?\n?/, '')
    .replace('getterCapable: true', 'getterCapable: true ');
  const newHash = createHash('sha256').update(modifiedCanonical).digest('hex');
  const reStamped = modifiedCanonical.replace(
    'export const BUNDLE = {',
    `export const BUNDLE = {\n  __hash: ${JSON.stringify(newHash)},`);
  const newBundle = { ...bundle, __hash: newHash };
  expectThrow(
    () => loader.openInstance(path, newBundle, reStamped, { id: 'D' }),
    'identity-changed');
});

test('维护者可查询某值的写入/观测阶段与阻断发版的未就绪边', async () => {
  const { artifacts, manifest } = await build('synth-livebinding.mod', 'synth-livebinding.config.json');
  const live = artifacts.find(a => a.target === 'live');
  const { inst, reasonLookup } = await loadFromArtifact(live, manifest);
  inst.loadEntry('view', reasonLookup);
  inst.invoke('view', 'tick', []);
  const story = inst.explainValue('core.rate');
  assert.ok(story.writes.length >= 2, '记录初值写与再赋值');
  assert.deepEqual(story.writes.map(w => w.value), [2, 3]);
  assert.ok(story.observed.length > 0, '记录观测点');
  assert.equal(story.current, 3);

  const lazy = await build('synth-lazy.mod', 'synth-lazy.config.json');
  const lazyArtifact = lazy.artifacts.find(a => a.target === 'live');
  const loaded = await loadFromArtifact(lazyArtifact, lazy.manifest);
  try { loaded.inst.loadEntry('lazy-ok', loaded.reasonLookup); } catch { /* 继续 */ }
  expectThrow(() => loaded.inst.invoke('lazy-ok', 'go', []), 'async-block');
  const blocked = loaded.inst.blockedEdges();
  assert.ok(blocked.some(e => e.phase === 'async-blocked' && e.blockedBy === 'addon'));
});

test('链接器说明另一入口为何可独立装载', async () => {
  const { manifest } = await build('synth-live.mod', 'synth-live.config.json');
  const math = manifest.verdicts.find(v => v.entry === 'math-reexport' && v.target === 'live');
  assert.equal(math.independentLoad.canLoadAlone, true);
  assert.ok(Array.isArray(math.independentLoad.closure));
  assert.ok(math.independentLoad.note.includes('独立') || math.independentLoad.note.includes('共享'));
  // 闭包只含该入口真实依赖
  assert.ok(math.independentLoad.closure.includes('math'));
  assert.ok(!math.independentLoad.closure.includes('panel'), '不拖入无关入口模块');
});

test('宿主对象导出与再导出两跳保持真实单元引用', async () => {
  const { artifacts, manifest } = await build('synth-live.mod', 'synth-live.config.json');
  const live = artifacts.find(a => a.target === 'live');
  const { inst, reasonLookup } = await loadFromArtifact(live, manifest);
  const math = inst.loadEntry('math-reexport', reasonLookup);
  assert.equal(math.label, 'saw', 'math 经再导出取得 osc.label');
  const direct = inst.loadEntry('direct', reasonLookup);
  assert.equal(direct.surface, 'saw');
  assert.equal(direct.probe, 240, '实时 freq = tempo*2 = 120*2');
});

test('落盘产物可被独立加载且清单哈希自洽', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pack-'));
  try {
    const source = await readProg('synth-lazy.mod');
    const config = await readCfg('synth-lazy.config.json');
    const result = await pack(source, config, dir);
    const disk = JSON.parse(await readFile(join(dir, 'pack-manifest.json'), 'utf8'));
    assert.ok(disk.bundles.every(b => /^[0-9a-f]{64}$/.test(b.hash)));
    const fileUrl = pathToFileURL(join(dir, 'bundle.live.mjs')).href;
    const mod = await import(fileUrl);
    assert.equal(mod.BUNDLE.target, 'live');
    assert.ok(result.written.length >= 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
