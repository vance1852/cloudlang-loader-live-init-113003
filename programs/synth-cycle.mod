// 合成插件组 C：循环依赖的三种形态。
// legal-a/legal-b：只有函数提升互相引用，初始化期不读取 -> 可发版；
// tdz-a/tdz-b：初始化期直接读对方尚未赋值的绑定 -> 实际读取位置被定位；
// self-loop：自反 import，读取自身未就绪导出时落 TDZ。
module legal-a live {
  import echoB from legal-b;
  export ping = 1;
  export func echoA() { return echoB(); }
}

module legal-b live {
  import echoA from legal-a;
  export pong = 2;
  export func echoB() { return echoA() + 1; }
}

module tdz-a live {
  import b from tdz-b;
  export a = read b + 1;
}

module tdz-b live {
  import a from tdz-a;
  export b = read a + 1;
}

module self-loop live {
  import mirror as twin from self-loop;
  export mirror = 1;
  export early = read twin;
}

module entry-legal live {
  import ping from legal-a;
  import echoA from legal-a;
  export live pingLive = read ping;
  export func call() { return ping; }
}
