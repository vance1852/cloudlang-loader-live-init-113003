# 推理插件混合模块的实时绑定与初始化交付

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

示例为输入草案，可扩展语法。export live 的表达式在消费时读取，普通 export 在初始化时求值一次。read 查当前真实值。object 的 getter 可保存实时性，固定导出的旧目标无该能力。register 为可观察宿主动作。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。

# 模块语言、离线打包与加载工具

在上述交换约定之上实现的一套小型工具链，把多只合成插件压进一个包并裁决循环依赖、实时绑定与按需导入。

## 语言（src/lang/）

源文件用 `.mod`。一个模块声明为 `module 名 live|object { ... }`，支持：

- `export live x = read y;` 实时引用：消费时才求值，读到当前真实值；
- `export x = 初值;` 普通导出：初始化期求值一次；`export x;` 仅声明，等待 `init x = ...;` 写入；
- `import a as b from m;` 静态导入（`as` 可省略）；`export { n } from m;` 与 `export * from m;` 再导出；
- `await m;` 按需导入，本地以 `m` 为惰性命名空间，`m.prop` 在函数内延迟读取；
- `export func f(...)` 函数（提升，可成环）、`let`、`if/return`、`register "标签";` 可观察宿主动作、`host.prop = ...` 宿主对象写；
- `read x` 是显式读取一元算符；标识符支持 kebab-case，`a - b` 仍是减法。

## 编译与链接（src/compiler/）

- analyzer.mjs 建绑定单元图，用 Tarjan 求静态依赖 SCC，并按入口做抽象执行，区分三类情形且都追到实际读取位置：
  - `cycle-info` 声明可成环（仅信息）；
  - `tdz-read` 执行期读到尚未赋值的单元（给出 readAt/writeAt）；
  - `async-block` 初始化期触按需边或互相 await（给出 blockedBy/依赖链）。
  循环里绝不用 null/undefined 占位：所有引用指向真实单元，未赋值读取抛真实 TDZ。
- linker.mjs 按「目标端 × 入口」裁决。live 目标（getter=true）用访问器保实时；legacy 目标（一次取值）只在快照与实时取值等价时发版，否则拒绝该入口（`legacy-live-surface` / `legacy-snapshot-stale`），并为每个入口给出 `independentLoad` 闭包与「为何可独立装载」说明。
- codegen.mjs 生成单包 JS：单元别名在运行时压平，register/初始化在实例内只跑一次。

## 运行时宿主（src/runtime/host.mjs）

`BundleLoader` 按路径登记产物身份（剥掉 `__hash` 行后重算 SHA-256）：同路径身份一致才重开且开在新实例作用域，篡改报 `identity-mismatch`，同路径换产物报 `identity-changed`。`LoadInstance` 模拟模块就绪（`markReady`）、记录写入/观测/注册/阻断全阶段轨迹，提供 `explainValue(binding)` 与 `blockedEdges()` 让维护者追溯某个值在哪一阶段写入、被谁观测、哪条未就绪边阻止发版。

## 命令行

```
node src/cli.mjs build  <program.mod> <config.json> <outDir>
node src/cli.mjs run    <outDir/bundle.<target>.mjs> <entryId> [--ready m] [--invoke fn=json]
node src/cli.mjs explain <outDir/pack-manifest.json> [entryId]
node src/cli.mjs trace   <outDir/bundle.<target>.mjs> <entryId>
node scripts/build-all.mjs   # 复跑 programs/ 下全部插件
```

插件程序在 `programs/`：synth-live（实时/宿主/再导出/函数环）、synth-lazy（按需导入与互等）、synth-cycle（合法环/TDZ/自反环）、synth-livebinding（live 跟随 vs legacy 冻结）。对应 `*.config.json` 声明 live/legacy 目标与各入口。端到端断言见 `test/e2e.test.mjs`。
