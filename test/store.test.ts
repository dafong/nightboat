import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';

async function freshStore() {
  const dir = await mkdtemp(join(tmpdir(), 'nb-test-'));
  const store = openStore(join(dir, 'test.db'));
  await store.init();
  return store;
}

test('记忆：写入后可按关键词检索', async () => {
  const store = await freshStore();
  await store.saveNote({ owner: 'analyst', path: 'coat_task.md', content: 'coat_task 是外套任务开关' });
  const hits = await store.findNotes({ query: '外套' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.path, 'coat_task.md');
  await store.close();
});

test('记忆：同一路径重复写入是更新而不是新增', async () => {
  const store = await freshStore();
  await store.saveNote({ owner: 'analyst', path: 'a.md', content: '第一版' });
  await store.saveNote({ owner: 'analyst', path: 'a.md', content: '第二版' });
  const hits = await store.findNotes({ query: '第二版' });
  assert.equal(hits.length, 1);
  assert.match(hits[0]!.content, /第二版/);
  await store.close();
});

test('记忆：按 owner 与 tags 过滤', async () => {
  const store = await freshStore();
  await store.saveNote({ owner: 'analyst', path: 'x.md', content: '分析结论', tags: ['analysis'] });
  await store.saveNote({ owner: 'dev', path: 'y.md', content: '开发脚本', tags: ['script'] });

  assert.equal((await store.findNotes({ owner: 'analyst' })).length, 1);
  assert.equal((await store.findNotes({ tags: ['script'] }))[0]!.owner, 'dev');
  await store.close();
});

test('任务：按来源去重', async () => {
  const store = await freshStore();
  const task = await store.createTask({
    agentId: 'analyst',
    channel: 'feishu',
    channelKey: 'app:chat',
    sourceKey: 'om_1',
    input: 'hello',
  });
  assert.ok(task.id > 0);
  const same = await store.findBySource('feishu', 'app:chat', 'om_1');
  assert.equal(same?.id, task.id);
  assert.equal(await store.findBySource('feishu', 'app:chat', 'om_2'), null);
  await store.close();
});
