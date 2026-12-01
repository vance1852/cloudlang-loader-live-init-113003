#!/usr/bin/env node
// 一次性复跑全部插件程序：为每份 .mod 生成 live/legacy 两个产物并打印裁决摘要。
import { rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { packFromFile } from '../src/compiler/pack.mjs';

const root = process.cwd();
const programs = [
  ['fixtures/program.txt', 'programs/fixture.config.json', 'fixture'],
  ['programs/synth-live.mod', 'programs/synth-live.config.json', 'synth-live'],
  ['programs/synth-lazy.mod', 'programs/synth-lazy.config.json', 'synth-lazy'],
  ['programs/synth-cycle.mod', 'programs/synth-cycle.config.json', 'synth-cycle'],
  ['programs/synth-livebinding.mod', 'programs/synth-livebinding.config.json', 'synth-livebinding'],
];

const outBase = join(root, 'dist');
await rm(outBase, { recursive: true, force: true });
await mkdir(outBase, { recursive: true });

for (const [src, cfg, name] of programs) {
  const outDir = join(outBase, name);
  const { manifest } = await packFromFile(join(root, src), join(root, cfg), outDir);
  console.log(`\n■ ${name}`);
  for (const b of manifest.bundles) {
    console.log(`  ${b.target.padEnd(7)} hash=${b.hash.slice(0, 12)}  blocked=[${b.blockedEntries.join(', ')}]`);
  }
  for (const f of manifest.faults) {
    const where = f.loc ? ` (${String(f.loc.file).split('/').pop()}:${f.loc.line}:${f.loc.col})` : '';
    console.log(`  · ${f.kind}/${f.entry ?? '-'}${where}: ${f.message}`);
  }
}

console.log('\n产物写入 dist/<program>/bundle.{live,legacy}.mjs 与 pack-manifest.json');
