import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConcurrencyGate } from '../src/runtime.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('并发闸门：上限内立即通过，超出排队', async () => {
  const gate = new ConcurrencyGate();
  const order: string[] = [];

  await gate.acquire('a', 2);
  await gate.acquire('a', 2);
  assert.equal(gate.active('a'), 2);

  let thirdAcquired = false;
  const third = gate.acquire('a', 2).then(() => { thirdAcquired = true; order.push('third'); });
  await sleep(10);
  assert.equal(thirdAcquired, false, '第三个应排队');

  gate.release('a');
  await third;
  assert.equal(thirdAcquired, true, '释放后第三个拿到槽位');
  assert.equal(gate.active('a'), 2);
  await third;
  gate.release('a');
  gate.release('a');
  assert.equal(gate.active('a'), 0);
});

test('并发闸门：不同 Agent 互不影响', async () => {
  const gate = new ConcurrencyGate();
  await gate.acquire('a', 1);
  await gate.acquire('b', 1);
  assert.equal(gate.active('a'), 1);
  assert.equal(gate.active('b'), 1);
  gate.release('a');
  gate.release('b');
});
