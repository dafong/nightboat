import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Registry } from '../src/registry.js';
import type { PlatformConfig } from '../src/config.js';

const config: PlatformConfig = {
  dir: '.',
  models: [
    { id: 'flash', route: 'gateway', model: 'deepseek/deepseek-v4-flash', tiers: ['fast'], vision: false },
    { id: 'pro', route: 'gateway', model: 'deepseek/deepseek-v4-pro', tiers: ['strong'], vision: false },
    { id: 'claude', route: 'gateway', model: 'anthropic/claude-sonnet-5-5', tiers: ['strong', 'vision'], vision: true },
  ],
  agents: [
    {
      id: 'dev',
      name: '开发助理',
      persona: '',
      capabilities: { repo: { repo: 'cloth', mode: 'write', sparse: null }, deploy: { script: '/x.sh' }, memory: {} },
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
      capabilities: { repo: { repo: 'game', mode: 'read', sparse: 'v1' }, memory: {} },
      models: { default: 'flash', allow: ['flash', 'claude'], prefer: [] },
      policy: { concurrency: 1, taskTimeoutMin: 15, permissionMode: 'workspace-write', requireApproval: [] },
    },
  ],
  bindings: [
    { id: 'b1', channel: 'feishu', channelKey: { appId: 'app1', chatId: 'chatA' }, agentId: 'dev', mode: 'dedicated', routes: [], priority: 10 },
    { id: 'b2', channel: 'feishu', channelKey: { appId: 'app1', chatId: 'chatA' }, agentId: 'analyst', mode: 'dedicated', routes: [], priority: 50 },
    { id: 'b3', channel: 'feishu', channelKey: { appId: 'app1', chatId: 'chatB' }, agentId: 'analyst', mode: 'dedicated', routes: [], priority: 10 },
  ],
  workflows: [],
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

test('shared 模式：前缀路由并去掉前缀', () => {
  const shared = {
    ...config.bindings[2]!,
    id: 'shared',
    mode: 'shared' as const,
    agentId: 'analyst',
    routes: [{ prefix: '开发', agent: 'dev' }],
  };
  assert.deepEqual(registry.routeText(shared, '开发 改一下 README'), { agentId: 'dev', text: '改一下 README' });
  assert.deepEqual(registry.routeText(shared, '看看这个配置'), { agentId: 'analyst', text: '看看这个配置' });
});

test('dedicated 模式：不解析前缀', () => {
  const dedicated = config.bindings[0]!;
  assert.deepEqual(registry.routeText(dedicated, '开发 xx'), { agentId: 'dev', text: '开发 xx' });
});
