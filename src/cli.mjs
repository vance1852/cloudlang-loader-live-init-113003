#!/usr/bin/env node
// 命令行：
//   node src/cli.mjs build  <program.mod> <config.json> <outDir>
//   node src/cli.mjs run    <outDir/bundle.<target>.mjs> <entryId> [--ready mod,mod] [--invoke fn=json]
//   node src/cli.mjs explain <outDir/pack-manifest.json> [entryId]
//   node src/cli.mjs trace   <outDir/bundle.<target>.mjs> <entryId>
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve, dirname, basename } from 'node:path';
import { packFromFile } from './compiler/pack.mjs';
import { BundleLoader, BundleError } from './runtime/host.mjs';

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'build') return build(args);
  if (cmd === 'run') return run(args);
  if (cmd === 'explain') return explain(args);
  if (cmd === 'trace') return trace(args);
  usage();
}

function usage() {
  console.error('用法: build <program.mod> <config.json> <outDir> | run <bundle> <entry> [--ready m] | explain <manifest> [entry] | trace <bundle> <entry>');
  process.exit(1);
}

async function build([programPath, configPath, outDir]) {
  if (!programPath || !configPath || !outDir) usage();
  const { manifest } = await packFromFile(resolve(programPath), resolve(configPath), resolve(outDir));
  console.log(JSON.stringify({
    built: manifest.bundles.map(b => ({ target: b.target, hash: b.hash.slice(0, 12), blocked: b.blockedEntries })),
    faults: manifest.faults.map(f => ({ kind: f.kind, entry: f.entry, message: f.message })),
  }, null, 2));
}

async function loadBundle(bundlePath) {
  const mod = await import(pathToFileURL(resolve(bundlePath)).href);
  return mod.BUNDLE;
}

function option(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function run(args) {
  const [bundlePath, entryId] = args;
  if (!bundlePath || !entryId) usage();
  const bundle = await loadBundle(bundlePath);
  const code = await readFile(resolve(bundlePath), 'utf8');
  const loader = new BundleLoader();
  const inst = loader.openInstance(resolve(bundlePath), bundle, code, { id: 'cli' });
  const manifestPath = resolve(dirname(bundlePath), 'pack-manifest.json');
  let reasonLookup = () => [];
  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    reasonLookup = (target, entry) =>
      manifest.verdicts.find(v => v.target === target && v.entry === entry)?.reasons ?? [];
  } catch { /* 无清单时仅靠产物内 blocked 标记 */ }

  try {
    const ns = inst.loadEntry(entryId, reasonLookup);
    const ready = option('--ready');
    if (ready) for (const m of ready.split(',')) inst.markReady(m.trim());
    const invoke = option('--invoke');
    let invokeResult;
    if (invoke) {
      const [fn, jsonArgs] = invoke.split('=');
      invokeResult = inst.invoke(entryId, fn, jsonArgs ? JSON.parse(jsonArgs) : []);
    }
    console.log(JSON.stringify({
      ok: true,
      namespace: snapshot(ns),
      invokeResult: invokeResult ?? null,
      registers: inst.events({ phase: 'register' }).map(e => ({ mod: e.mod, label: e.label })),
    }, null, 2));
  } catch (err) {
    if (err instanceof BundleError) {
      console.log(JSON.stringify({
        ok: false,
        code: err.code,
        message: err.message,
        loc: err.loc ?? null,
        blockedBy: err.blockedBy ?? null,
        reasons: err.reasons ?? null,
        timelineTail: inst.timeline.slice(-5),
      }, null, 2));
      process.exitCode = 2;
    } else throw err;
  }
}

async function explain(args) {
  const [manifestPath, entryId] = args;
  const manifest = JSON.parse(await readFile(resolve(manifestPath), 'utf8'));
  const verdicts = entryId
    ? manifest.verdicts.filter(v => v.entry === entryId)
    : manifest.verdicts;
  console.log(JSON.stringify({
    faults: manifest.faults,
    verdicts: verdicts.map(v => ({
      target: v.target, entry: v.entry, shippable: v.shippable,
      reasons: v.reasons.map(r => ({ code: r.code, message: r.message, loc: r.loc })),
      independentLoad: v.independentLoad,
      cycles: v.cycles,
    })),
  }, null, 2));
}

async function trace(args) {
  const [bundlePath, entryId] = args;
  const bundle = await loadBundle(bundlePath);
  const code = await readFile(resolve(bundlePath), 'utf8');
  const loader = new BundleLoader();
  const inst = loader.openInstance(resolve(bundlePath), bundle, code, { id: 'trace' });
  try { inst.loadEntry(entryId, () => []); } catch { /* 阻断也保留轨迹 */ }
  console.log(JSON.stringify(inst.timeline, null, 2));
}

function snapshot(ns) {
  const out = {};
  for (const k of Object.keys(ns)) {
    const v = ns[k];
    out[k] = typeof v === 'function' ? '[Function]' : v;
  }
  return out;
}

main().catch(err => { console.error(err); process.exit(1); });
