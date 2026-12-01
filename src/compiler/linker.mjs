// 链接器：把分析结果按入口和目标端组合成可发版裁决。
//
// live 目标：getter 能力为真，实时绑定原样保留，宿主对象用访问器包装。
// legacy 目标：只提供一次取值接口（数据属性）。
//   - 可达子图里若有 live 导出经宿主表面暴露 => 拒绝该入口（拒绝只在该入口可达的组合）；
//   - 可达子图里若有初始化后再次写入经由宿主表面暴露 => 拒绝（快照会过期）；
//   - 其余入口独立装载，链接器说明其闭包与共享关系。
// 绝不用空值补循环：所有环都由真实单元与 TDZ 规则表达。

export function link(analysis, targetSpecs) {
  const { mods, cells, cycles, faults, entries } = analysis;

  function reachableFrom(root) {
    const set = new Set();
    const walk = (name, viaLazy = false) => {
      if (set.has(name)) return;
      set.add(name);
      const rec = mods.get(name);
      for (const d of rec.staticDeps) walk(d, false);
      for (const d of rec.lazyDeps) walk(d, true);
    };
    walk(root);
    return set;
  }

  // 入口可达闭包（含按需边）与静态闭包（初始化期实际会执行的部分）
  const reachability = new Map();
  for (const entry of entries) {
    const full = reachableFrom(entry.root);
    const staticSet = new Set();
    const walkStatic = name => {
      if (staticSet.has(name)) return;
      staticSet.add(name);
      mods.get(name).staticDeps.forEach(walkStatic);
    };
    walkStatic(entry.root);
    reachability.set(entry.id, { full, static: staticSet });
  }

  // 每个模块的宿主暴露面：object 模块的全部导出；以及 host.属性写
  function exposedHostWrites(modName) {
    const rec = mods.get(modName);
    const out = [];
    for (const stmt of rec.ast.body) {
      if ((stmt.kind === 'init' || stmt.kind === 'assign')
        && stmt.target.kind === 'member'
        && stmt.target.object.kind === 'ident'
        && stmt.target.object.name === 'host') {
        out.push({ property: stmt.target.property, loc: stmt.loc });
      }
    }
    return out;
  }

  // 某单元在模块导出面的暴露路径（沿再导出链）
  function exportPath(modName, cellId) {
    const rec = mods.get(modName);
    for (const [exportName, id] of rec.exports) {
      let cell = cells.get(id);
      if (cell.kind === 'import' && cell.aliasOf) cell = cells.get(cell.aliasOf);
      if (cell.id === cellId) return `${modName}.${exportName}`;
    }
    if (rec.starReexport) {
      const inner = exportPath(rec.starReexport, cellId);
      if (inner) return `${modName}.* -> ${inner}`;
    }
    return null;
  }

  // 找到模块体中对某单元的再赋值（init/assign，非首次声明写）
  function reassignments(modName, cellId) {
    const rec = mods.get(modName);
    const out = [];
    const localName = ([...rec.locals.entries()].find(([, id]) => id === cellId) || [])[0];
    if (!localName) return out;
    for (const stmt of rec.ast.body) {
      if ((stmt.kind === 'init' || stmt.kind === 'assign')
        && stmt.target.kind === 'ident' && stmt.target.name === localName) {
        out.push(stmt.loc);
      }
    }
    return out;
  }

  const reports = [];
  for (const target of targetSpecs) {
    for (const entry of entries) {
      const { full, static: staticSet } = reachability.get(entry.id);
      const verdict = {
        target: target.id,
        entry: entry.id,
        root: entry.root,
        shippable: true,
        reasons: [],
        advisories: [],
        reachable: [...full].sort(),
        staticClosure: [...staticSet].sort(),
        lazyEdges: [...full].flatMap(m =>
          [...mods.get(m).lazyDeps].filter(d => full.has(d)).map(d => ({ from: m, to: d }))),
        cycles: cycles.filter(c => c.some(m => staticSet.has(m))),
      };

      // 该入口自己的硬故障
      const hard = faults.filter(f => f.entry === entry.id && (f.kind === 'tdz-read' || f.kind === 'async-block'));
      for (const f of hard) {
        verdict.shippable = false;
        verdict.reasons.push({ code: f.kind, loc: f.loc, message: f.message, detail: f });
      }

      if (target.getter === false) {
        // 解析单元别名到真实单元
        const realCell = id => {
          let guard = 0;
          let cell = cells.get(id);
          while (cell.kind === 'import' && cell.aliasOf && guard++ < 1000) cell = cells.get(cell.aliasOf);
          return cell;
        };
        // 该入口闭包内，单元是否在初始化之后仍可能变化（live 表达式或存在再赋值语句）
        const changesAfterInit = cell => {
          if (cell.kind === 'live') return true;
          return reassignments(cell.mod, cell.id).length > 0;
        };
        // 该变化是否能从入口表面观察到：变化单元被某可达模块的导出面引用
        const observableFromEntry = cell => {
          for (const m of full) {
            for (const [, id] of mods.get(m).exports) {
              if (realCell(id).id === cell.id) return true;
            }
          }
          return false;
        };

        for (const modName of full) {
          const rec = mods.get(modName);
          // 1) object 模块表面：解析别名后，若暴露的是 live 单元则拒绝
          if (rec.target === 'object') {
            for (const [exportName, id] of rec.exports) {
              const cell = realCell(id);
              if (cell.kind === 'live') {
                verdict.shippable = false;
                verdict.reasons.push({
                  code: 'legacy-live-surface',
                  loc: cell.loc,
                  message: `legacy 目标无 getter：${modName}.${exportName} 实时绑定到 ${cell.mod}.${cell.name}，数据属性会在初始化时冻结`,
                  detail: { binding: `${cell.mod}.${cell.name}`, exposedAt: `${modName}.${exportName}` },
                });
              } else if (changesAfterInit(cell) && observableFromEntry(cell)) {
                verdict.shippable = false;
                verdict.reasons.push({
                  code: 'legacy-snapshot-stale',
                  loc: cell.loc,
                  message: `legacy 目标下 ${modName}.${exportName} 是 ${cell.mod}.${cell.name} 的一次性快照，而该绑定初始化后仍会被再赋值`,
                  detail: { binding: `${cell.mod}.${cell.name}`, reassignAt: reassignments(cell.mod, cell.id) },
                });
              }
            }
          }
          // 2) 经由 host 对象写出的绑定，来源单元之后还会变化且可观察
          for (const hw of exposedHostWrites(modName)) {
            const stmt = rec.ast.body.find(s => s.loc === hw.loc);
            const reads = collectReads(stmt.value);
            for (const name of reads) {
              const id = rec.locals.get(name);
              if (!id) continue;
              const cell = realCell(id);
              if (changesAfterInit(cell) && observableFromEntry(cell)) {
                verdict.shippable = false;
                verdict.reasons.push({
                  code: 'legacy-snapshot-stale',
                  loc: hw.loc,
                  message: `legacy 目标下 host.${hw.property} 的快照来自会变化的 ${cell.mod}.${cell.name}，宿主对象只取一次值`,
                  detail: {
                    binding: `${cell.mod}.${cell.name}`,
                    hostWriteAt: hw.loc,
                    reassignAt: reassignments(cell.mod, cell.id),
                  },
                });
              }
            }
          }
        }
        if (verdict.shippable) {
          verdict.advisories.push({
            code: 'legacy-freeze',
            message: '普通导出在 legacy 表面为一次性数据属性；本入口可达面内的来源单元在初始化后无可观察变化，快照与实时取值等价',
          });
        }
      }

      // 独立装载说明：该入口闭包是否与其他入口共享模块
      const others = entries.filter(e => e.id !== entry.id)
        .map(e => {
          const other = reachability.get(e.id);
          const shared = [...full].filter(m => other.full.has(m));
          return shared.length ? { entry: e.id, shared: shared.sort() } : null;
        }).filter(Boolean);
      verdict.independentLoad = {
        canLoadAlone: true,
        closure: [...full].sort(),
        note: others.length
          ? `可独立装载；与其他入口共享模块 ${others.map(o => `${o.entry}[${o.shared.join(',')}]`).join('；')}，运行时同一实例内只初始化一次`
          : '闭包独立，不依赖其他入口的任何模块',
      };
      reports.push(verdict);
    }
  }

  return { reports, reachability };
}

function collectReads(expr) {
  const names = new Set();
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (node.kind === 'ident') names.add(node.name);
    for (const key of Object.keys(node)) {
      const v = node[key];
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object' && 'kind' in v) walk(v);
    }
  };
  walk(expr);
  return names;
}
