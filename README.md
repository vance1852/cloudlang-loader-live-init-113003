# 推理插件混合模块的实时绑定与初始化交付

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

示例为输入草案，可扩展语法。export live 的表达式在消费时读取，普通 export 在初始化时求值一次。read 查当前真实值。object 的 getter 可保存实时性，固定导出的旧目标无该能力。register 为可观察宿主动作。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。
