import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';
import { approvalNeeds, decideApproval, hasGrant, requestApproval } from '../src/approval.js';
import type { AgentDef } from '../src/config.js';

const agent: AgentDef = {
  id: 'dev',
  name: '开发助理',
  persona: '',
      description: '',
      identityId: 'id',
      executionId: 'ex',
      harness: { type: 'dsh' as const },
      answer: { style: 'concise' as const, evidence: false, showVerification: false, maxChars: 1200, docThreshold: 3000 },
      commands: [],
      owners: [],
  capabilities: { repo: { url: 'ssh://git@host/cloth.git', mode: 'write', sparse: null } },
  models: { default: 'flash', allow: ['flash'], prefer: [] },
  policy: { concurrency: 1, taskTimeoutMin: 20, permissionMode: 'workspace-write', requireApproval: ['repo:write'] },
};

async function freshStore() {
  const dir = await mkdtemp(join(tmpdir(), 'nb-approval-'));
  const store = openStore(join(dir, 'test.db'));
  await store.init();
  return store;
}

const log = () => {};

test('approvalNeeds：repo:write 解析成仓库范围', () => {
  assert.deepEqual(approvalNeeds(agent), [{ capability: 'repo', scope: 'cloth' }]);
});

test('没有授权时 hasGrant 为 false', async () => {
  const store = await freshStore();
  assert.equal(await hasGrant({ store, log }, 'dev', { capability: 'repo', scope: 'cloth' }), false);
  await store.close();
});

test('批准后写入限时授权，hasGrant 变 true', async () => {
  const store = await freshStore();
  const approval = await requestApproval(
    { store, log },
    { agent, need: { capability: 'repo', scope: 'cloth' }, subject: '申请写权限', taskId: null, channel: 'cli', channelKey: '' },
  );
  assert.equal(approval.status, 'pending');

  const result = await decideApproval({ store, log }, { approvalId: approval.id, approve: true, by: 'tester' });
  assert.equal(result.ok, true);
  assert.equal(result.approval?.status, 'approved');
  assert.equal(await hasGrant({ store, log }, 'dev', { capability: 'repo', scope: 'cloth' }), true);
  await store.close();
});

test('拒绝不产生授权', async () => {
  const store = await freshStore();
  const approval = await requestApproval(
    { store, log },
    { agent, need: { capability: 'repo', scope: 'cloth' }, subject: '申请写权限', taskId: null, channel: 'cli', channelKey: '' },
  );
  await decideApproval({ store, log }, { approvalId: approval.id, approve: false, by: 'tester' });
  assert.equal(await hasGrant({ store, log }, 'dev', { capability: 'repo', scope: 'cloth' }), false);
  await store.close();
});

test('重复决定被拒绝', async () => {
  const store = await freshStore();
  const approval = await requestApproval(
    { store, log },
    { agent, need: { capability: 'repo', scope: 'cloth' }, subject: 'x', taskId: null, channel: 'cli', channelKey: '' },
  );
  await decideApproval({ store, log }, { approvalId: approval.id, approve: true, by: 'a' });
  const second = await decideApproval({ store, log }, { approvalId: approval.id, approve: false, by: 'b' });
  assert.equal(second.ok, false);
  await store.close();
});
