// 合成插件组 B：await 按需导入。
// addon 是异步加载的扩展；good-lazy 只在函数内使用（合法），
// eager-touch 在初始化期就读取（异步边阻断），mutual-a/b 互相 await（无法闭合）。
module addon live {
  export kind = "expansion";
  export func boost(n) { return n * 10; }
  register "addon/unit";
}

module base live {
  await addon;
  export level = 4;
  export func later() { return read addon.boost(read level); }
  register "base/unit";
}

module good-lazy live {
  import level from base;
  import later from base;
  export live delayed = read level + 1;
  export func run() { return later(); }
  register "good-lazy/unit";
}

module eager-touch live {
  await addon;
  export tooSoon = read addon.kind;
}

module mutual-a live {
  await mutual-b;
  export a = 1;
}

module mutual-b live {
  await mutual-a;
  export b = 2;
}

module entryB live {
  import delayed from good-lazy;
  import run from good-lazy;
  export live probe = read delayed;
  export func go() { return run(); }
}
