import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Registry } from '../src/registry.js';
import type { PlatformConfig } from '../src/config.js';

const config: PlatformConfig = {
  dir: '.',
  providers: [{ id: 'gateway', name: 'gw', api: 'openai-completions', baseURL: 'https://x/v1', apiKeyEnv: 'K', enabled: true }],
  models: [
    { id: 'flash', provider: 'gateway', model: 'deepseek/deepseek-v4-flash', tiers: ['fast'], vision: false, enabled: true },
    { id: 'pro', provider: 'gateway', model: 'deepseek/deepseek-v4-pro', tiers: ['strong'], vision: false, enabled: true },
    { id: 'claude', provider: 'gateway', model: 'anthropic/claude-sonnet-5-5', tiers: ['strong', 'vision'], vision: true, enabled: true },
  ],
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
      capabilities: { repo: { url: 'ssh://git@host/cloth.git', mode: 'write', sparse: null }, deploy: { script: '/x.sh', uploadDir: '/tmp' }, memory: {} },
      models: {
        default: 'flash',
        allow: ['flash', 'pro', 'claude'],
        prefer: [{ when: { kind: 'verify' }, use: 'pro' }, { when: { kind: 'vision' }, use: 'claude' }],
      },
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
      capabilities: { repo: { url: 'ssh://git@host/game.git', mode: 'read', sparse: 'v1' }, memory: {} },
      models: { default: 'flash', allow: ['flash', 'claude'], prefer: [] },
      policy: { concurrency: 1, taskTimeoutMin: 15, permissionMode: 'workspace-write', requireApproval: [] },
    },
  ],
  agentConfigs: [],
  identities: [],
  executions: [],
  bindings: [
    { id: 'b1', channel: 'feishu', channelKey: { appId: 'app1', chatId: 'chatA' }, agentId: 'dev', priority: 10 },
    { id: 'b2', channel: 'feishu', channelKey: { appId: 'app1', chatId: 'chatA' }, agentId: 'analyst', priority: 50 },
    { id: 'b3', channel: 'feishu', channelKey: { appId: 'app1', chatId: 'chatB' }, agentId: 'analyst', priority: 10 },
  ],
  workflows: [],
  commands: [],
};

const registry = new Registry(config);

test('渠道绑定：同键冲突时取 priority 最高', () => {
  assert.equal(registry.resolveBinding('feishu', { appId: 'app1', chatId: 'chatA' })?.agentId, 'analyst');
  assert.equal(registry.resolveBinding('feishu', { appId: 'app1', chatId: 'chatB' })?.agentId, 'analyst');
  assert.equal(registry.resolveBinding('feishu', { appId: 'app2', chatId: 'chatA' }), null);
  assert.equal(registry.resolveBinding('email', { chatId: 'chatA' }), null);
});

test('能力路由：按仓库精确匹配', () => {
  const writers = registry.findAgents({ capability: 'repo', repo: 'cloth', requireWrite: true });
  assert.deepEqual(writers.map((a) => a.id), ['dev']);

  const anyRepo = registry.findAgents({ capability: 'repo' });
  assert.equal(anyRepo.length, 2);
});

test('能力路由：只读 Agent 不满足写要求', () => {
  const writers = registry.findAgents({ capability: 'repo', requireWrite: true });
  assert.ok(!writers.some((a) => a.id === 'analyst'));
});

test('能力路由：可写 Agent 可以被要求排除', () => {
  const found = registry.findAgents({ capability: 'repo', exclude: ['dev'] });
  assert.deepEqual(found.map((a) => a.id), ['analyst']);
});

test('能力路由：deploy 只有 dev 具备', () => {
  const found = registry.findAgents({ capability: 'deploy' });
  assert.deepEqual(found.map((a) => a.id), ['dev']);
});

test('模型选择：默认、按任务类型、显式指定', () => {
  const dev = registry.agent('dev')!;
  assert.equal(registry.pickModel(dev, undefined).id, 'flash');
  assert.equal(registry.pickModel(dev, 'verify').id, 'pro');
  assert.equal(registry.pickModel(dev, 'vision').id, 'claude');
  assert.equal(registry.pickModel(dev, 'edit').id, 'flash');
  assert.equal(registry.pickModel(dev, undefined, 'pro').id, 'pro');
});

test('模型选择：显式指定不在 allow 内要报错', () => {
  const analyst = registry.agent('analyst')!;
  assert.throws(() => registry.pickModel(analyst, undefined, 'pro'), /不允许使用模型/);
});

test('任务类型推断：图片优先于长文本', () => {
  assert.equal(registry.inferKind({ text: 'x', hasImage: true, tokensEstimate: 200_000 }), 'vision');
  assert.equal(registry.inferKind({ text: 'x', tokensEstimate: 200_000 }), 'long-context');
  assert.equal(registry.inferKind({ text: 'x' }), undefined);
});

