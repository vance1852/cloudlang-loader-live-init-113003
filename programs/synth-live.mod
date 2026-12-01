// 合成插件组 A：显式实时导出、宿主对象一次性快照、两跳再导出、函数提升成环。
module clock live {
  export tempo;
  export func bpm() { return read tempo; }
  init tempo = 120;
  register "clock/unit";
}

module osc live {
  import tempo from clock;
  import bpm from clock;
  export live freq = read tempo * 2;
  export label = "saw";
  export func describe() { return read label + "@" + bpm(); }
  register "osc/unit";
}

module panel object {
  import freq from osc;
  import label from osc;
  export face = read label;
  host.frozenFreq = read freq;
  register "panel/unit";
}

module math live {
  import next from seq;
  export double = next(3) * 2;
  export { label } from osc;
}

module seq live {
  import step from scale;
  export func next(n) { return n + step(); }
  export seed = 7;
}

module scale live {
  import next from seq;
  export func step() { return 1; }
  export span = next(10);
}
module entryA live {
  import freq from osc;
  import describe from osc;
  import face from panel;
  import double from math;
  export live probe = read freq;
  export surface = read face;
  export twice = read double;
  export func check() { return describe(); }
}
