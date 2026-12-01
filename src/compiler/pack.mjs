// 离线打包流水线：源程序 + 入口/目标配置 -> 每目标一个产物 + 链接报告 + 清单。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { parseSource } from '../lang/parser.mjs';
import { analyze } from './analyzer.mjs';
import { generate } from './codegen.mjs';

export async function packFromFile(sourcePath, configPath, outDir) {
  const source = await readFile(sourcePath, 'utf8');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  return pack(source, config, outDir, { sourcePath, configPath });
}

export function pack(source, config, outDir = null, meta = {}) {
  const file = meta.sourcePath ?? '<source>';
  const program = parseSource(source, file);
  const analysis = analyze(program, config.entries);
  const { artifacts, reports } = generate(program, analysis, config.targets, config.entries);

  const reasonLookup = (target, entry) =>
    reports.find(r => r.target === target && r.entry === entry)?.reasons ?? [];

  const bundleFiles = artifacts.map(a => ({
    target: a.target,
    file: `bundle.${a.target}.mjs`,
    hash: a.hash, // 规范哈希：剥掉 __hash 行后的代码哈希，由宿主侧复核
    blockedEntries: a.blockedEntries,
  }));

  const manifest = {
    version: 1,
    source: meta.sourcePath ?? null,
    sourceSha256: createHash('sha256').update(source).digest('hex'),
    targets: config.targets,
    entries: config.entries,
    bundles: bundleFiles,
    faults: analysis.faults,
    verdicts: reports.map(r => ({
      target: r.target,
      entry: r.entry,
      shippable: r.shippable,
      reasons: r.reasons,
      advisories: r.advisories,
      independentLoad: r.independentLoad,
      cycles: r.cycles,
      lazyEdges: r.lazyEdges,
    })),
  };

  const written = [];
  if (outDir) {
    return (async () => {
      await mkdir(outDir, { recursive: true });
      for (const a of artifacts) {
        const stamped = a.code.replace(
          'export const BUNDLE = {',
          `export const BUNDLE = {\n  __hash: ${JSON.stringify(a.hash)},`);
        const p = join(outDir, `bundle.${a.target}.mjs`);
        await writeFile(p, stamped);
        written.push(p);
      }
      const manifestPath = join(outDir, 'pack-manifest.json');
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
      written.push(manifestPath);
      return { manifest, written, reasonLookup };
    })();
  }
  return { manifest, written, reasonLookup, artifacts, analysis, reports };
}

export { resolve, dirname };
