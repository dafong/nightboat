import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Registry } from '../src/registry.js';
import { askAgent, resolveTarget, MAX_DEPTH } from '../src/messaging.js';
import type { PlatformConfig } from '../src/config.js';

const config: PlatformConfig = {
  dir: '.',
  providers: [{ id: 'gateway', name: 'gw', api: 'openai-completions', baseURL: 'https://x/v1', apiKeyEnv: 'K', enabled: true }],
  models: [{ id: 'flash', provider: 'gateway', model: 'deepseek/deepseek-v4-flash', tiers: [], vision: false, enabled: true }],
  agents: [
    {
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
      capabilities: {
        repo: { url: 'ssh://git@host/cloth.git', mode: 'write', sparse: null },
        deploy: { script: '/x.sh', uploadDir: '/tmp' },
        memory: {},
        messaging: {},
      },
      models: { default: 'flash', allow: ['flash'], prefer: [] },
      policy: { concurrency: 1, taskTimeoutMin: 20, permissionMode: 'workspace-write', requireApproval: [] },
    },
    {
      id: 'analyst',
      name: '产品分析师',
      persona: '',
      description: '',
      identityId: 'id',
      executionId: 'ex',
      harness: { type: 'dsh' as const },
      answer: { style: 'concise' as const, evidence: false, showVerification: false, maxChars: 1200, docThreshold: 3000 },
      commands: [],
      owners: [],
      capabilities: { repo: { url: 'ssh://git@host/game.git', mode: 'read', sparse: 'v1' }, memory: {}, messaging: {} },
      models: { default: 'flash', allow: ['flash'], prefer: [] },
      policy: { concurrency: 1, taskTimeoutMin: 15, permissionMode: 'workspace-write', requireApproval: [] },
    },
    {
      id: 'silent',
      name: '无消息能力',
      persona: '',
      description: '',
      identityId: 'id',
      executionId: 'ex',
      harness: { type: 'dsh' as const },
      answer: { style: 'concise' as const, evidence: false, showVerification: false, maxChars: 1200, docThreshold: 3000 },
      commands: [],
      owners: [],
      capabilities: { repo: { url: 'ssh://git@host/game.git', mode: 'read', sparse: null } },
      models: { default: 'flash', allow: ['flash'], prefer: [] },
      policy: { concurrency: 1, taskTimeoutMin: 15, permissionMode: 'read-only', requireApproval: [] },
    },
  ],
  agentConfigs: [],
  identities: [],
  executions: [],
  bindings: [],
  workflows: [],
  commands: [],
};

const registry = new Registry(config);
const store = {
  createMessage: async () => {},
  finishMessage: async () => {},
} as never;
const runtime = { run: async () => ({ status: 'answered', text: '对方结论', modelUsed: 'flash', task: {} }) } as never;
const log = () => {};

test('resolveTarget：点名优先', () => {
  assert.equal(resolveTarget(registry, { toAgent: 'analyst' })?.id, 'analyst');
  assert.equal(resolveTarget(registry, { toAgent: 'nobody' }), null);
});

test('resolveTarget：按能力 + 仓库路由', () => {
  assert.equal(resolveTarget(registry, { capability: 'repo', repo: 'game' })?.id, 'analyst');
  assert.equal(resolveTarget(registry, { capability: 'repo', repo: 'cloth' })?.id, 'dev');
  assert.equal(resolveTarget(registry, { capability: 'deploy' })?.id, 'dev');
  assert.equal(resolveTarget(registry, { capability: 'permission' }), null);
});

test('resolveTarget：排除自己', () => {
  // 排除 analyst 后，还有同仓库只读能力的 silent
  assert.equal(resolveTarget(registry, { capability: 'repo', repo: 'game' }, 'analyst')?.id, 'silent');
});

test('askAgent：超过深度上限直接拒绝', async () => {
  const out = await askAgent({ registry, runtime, store, log }, {
    fromAgent: 'dev',
    question: '再问一层',
    toAgent: 'analyst',
    depth: MAX_DEPTH,
  });
  assert.equal(out.ok, false);
  assert.match(out.reason ?? '', /上限/);
});

test('askAgent：没有 messaging 能力不能求助', async () => {
  const out = await askAgent({ registry, runtime, store, log }, {
    fromAgent: 'silent',
    question: 'hi',
    toAgent: 'analyst',
    depth: 0,
  });
  assert.equal(out.ok, false);
  assert.match(out.reason ?? '', /messaging/);
});

test('askAgent：不能向自己求助', async () => {
  const out = await askAgent({ registry, runtime, store, log }, {
    fromAgent: 'dev',
    question: 'hi',
    toAgent: 'dev',
    depth: 0,
  });
  assert.equal(out.ok, false);
  assert.match(out.reason ?? '', /自己/);
});

test('askAgent：正常转派返回对方结论', async () => {
  const out = await askAgent({ registry, runtime, store, log }, {
    fromAgent: 'dev',
    question: '这个配置啥意思',
    capability: 'repo',
    repo: 'game',
    depth: 0,
  });
  assert.equal(out.ok, true);
  assert.equal(out.target, 'analyst');
  assert.equal(out.answer, '对方结论');
});
