// 实时绑定专项：初始化后显式更新，验证 live 跟随、legacy 冻结。
module core live {
  export rate;
  init rate = 2;
  register "core/unit";
  export func bump() { rate = read rate + 1; return read rate; }
  export func current() { return read rate; }
}

module view live {
  import rate from core;
  import bump from core;
  import current from core;
  export live show = read rate;
  export func tick() { return bump(); }
  export func now() { return current(); }
}

module panel object {
  import show from view;
  export snapshot = read show;
}
