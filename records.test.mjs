import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("两个入口共享实例，有一次初始化后的显式更新。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(records.events[0].instance,records.events[1].instance);
  assert.notEqual(records.events[0].instance,records.events[5].instance);
});
