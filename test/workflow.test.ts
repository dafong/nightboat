import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';
import { onApprovalDecided, renderTemplate, startRun } from '../src/workflow.js';
import type { PlatformConfig } from '../src/config.js';

const config = {
  dir: '.',
  models: [],
  bindings: [],
  agents: [
    { id: 'analyst', name: '分析师', persona: '', capabilities: {}, models: { default: 'flash', allow: ['flash'], prefer: [] }, policy: { concurrency: 1, taskTimeoutMin: 5, permissionMode: 'read-only', requireApproval: [] } },
    { id: 'dev', name: '开发助理', persona: '', capabilities: {}, models: { default: 'flash', allow: ['flash'], prefer: [] }, policy: { concurrency: 1, taskTimeoutMin: 5, permissionMode: 'workspace-write', requireApproval: [] } },
  ],
  workflows: [
    {
      id: 'demo',
      name: '演示',
      steps: [
        { id: 'plan', type: 'agent_task', agent: 'analyst', input: '{{input}}' },
        { id: 'gate', type: 'human_approval', subject: '等批准', approvers: ['t'], timeout: '1h', on_timeout: 'deny' },
        { id: 'build', type: 'agent_task', agent: 'dev', input: '按结论执行：{{plan.output}}' },
      ],
    },
  ],
} as unknown as PlatformConfig;

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'nb-flow-'));
  const store = openStore(join(dir, 'test.db'));
  await store.init();
  const calls: string[] = [];
  const runtime = {
    run: async (req: { agentId: string; prompt: string }) => {
      calls.push(`${req.agentId}:${req.prompt.slice(0, 30)}`);
      return { status: 'answered', text: `结论来自${req.agentId}`, modelUsed: 'flash', task: {} };
    },
  } as never;
  const log = () => {};
  const registry = { config, agent: (id: string) => config.agents.find((a: { id: string }) => a.id === id) };
  return { store, runtime, deps: { store, runtime, registry, log }, calls };
}

test('模板渲染：input 与 step 输出', () => {
  assert.equal(renderTemplate('问：{{input}}', { input: 'abc' }), '问：abc');
  assert.equal(renderTemplate('执行：{{plan.output}}', { 'plan.output': '结论' }), '执行：结论');
  assert.equal(renderTemplate('{{missing}}', {}), '');
});

test('流程：跑到人工节点暂停，批准后继续到完成', async () => {
  const { store, deps, calls } = await setup();
  const started = await startRun(deps, 'demo', '我的问题', 'cli', '');

  assert.equal(started.status, 'awaiting_approval');
  assert.ok(started.approvalId);

  const step = await store.getStep(started.runId, 'gate');
  assert.equal(step?.status, 'awaiting_approval');
  assert.equal(calls.length, 1, '第一步执行一次');
  assert.ok(calls[0]!.startsWith('analyst:'));

  await onApprovalDecided(deps, started.approvalId!, true);

  const run = await store.getRun(started.runId);
  assert.equal(run?.status, 'completed');
  assert.equal(calls.length, 2);
  assert.ok(calls[1]!.startsWith('dev:'));
  assert.match(calls[1]!, /结论来自analyst/, '第二步拿到第一步产出');
  await store.close();
});

test('流程：拒绝则终止', async () => {
  const { store, deps } = await setup();
  const started = await startRun(deps, 'demo', '问题', 'cli', '');
  await onApprovalDecided(deps, started.approvalId!, false);

  const run = await store.getRun(started.runId);
  assert.equal(run?.status, 'rejected');
  assert.equal((await store.getStep(started.runId, 'build'))?.status ?? 'missing', 'missing');
  await store.close();
});
