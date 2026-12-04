import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandsForAgent, expandPrompt, matchCommand, renderHelp } from '../src/commands.js';
import type { AgentDef, CommandDef, PlatformConfig } from '../src/config.js';

const cmd = (partial: Partial<CommandDef> & { id: string; triggers: string[] }): CommandDef => ({
  name: '',
  description: '',
  kind: 'builtin',
  handler: 'help',
  scope: 'shared',
  agent: null,
  requires: null,
  approval: null,
  prompt: null,
  ...partial,
});

const agent = (id: string, caps: Record<string, unknown> = {}): AgentDef =>
  ({ id, capabilities: caps } as unknown as AgentDef);

const config = (commands: CommandDef[]): PlatformConfig => ({ commands } as unknown as PlatformConfig);

test('精确匹配与带参数匹配', () => {
  const commands = [cmd({ id: 'deploy', triggers: ['部署', 'deploy'] })];
  assert.equal(matchCommand('部署', commands)?.command.id, 'deploy');
  assert.equal(matchCommand('  部署 #12 ', commands)?.args, '12');
  assert.equal(matchCommand('deploy', commands)?.command.id, 'deploy');
  assert.equal(matchCommand('部署一下', commands), null, '不是触发词，不误触');
});

test('prompt 指令支持斜杠前缀和参数', () => {
  const commands = [cmd({ id: 'review', kind: 'prompt', prompt: '审查 {args}', triggers: ['/review'] })];
  assert.equal(matchCommand('/review', commands)?.command.id, 'review');
  assert.equal(matchCommand('/review 登录模块', commands)?.args, '登录模块');
  assert.equal(expandPrompt(commands[0]!, '登录模块'), '审查 登录模块');
});

test('能力过滤：没有 deploy 能力看不到发布指令', () => {
  const commands = [cmd({ id: 'deploy', triggers: ['部署'], requires: 'deploy' }), cmd({ id: 'help', triggers: ['help'] })];
  const noDeploy = commandsForAgent(config(commands), agent('a', { memory: {} }));
  assert.deepEqual(noDeploy.map((c) => c.id), ['help']);
  const withDeploy = commandsForAgent(config(commands), agent('a', { deploy: {} }));
  assert.deepEqual(withDeploy.map((c) => c.id).sort(), ['deploy', 'help']);
});

test('Agent 专属指令覆盖同名公共指令', () => {
  const shared = cmd({ id: 'deploy-shared', triggers: ['部署'], scope: 'shared' });
  const own = cmd({ id: 'deploy-own', triggers: ['部署'], scope: 'agent', agent: 'a' });
  const other = cmd({ id: 'deploy-other', triggers: ['部署'], scope: 'agent', agent: 'b' });
  const list = commandsForAgent(config([shared, own, other]), agent('a'));
  assert.equal(list.some((c) => c.id === 'deploy-own'), true);
  assert.equal(list.some((c) => c.id === 'deploy-shared'), false);
  assert.equal(list.some((c) => c.id === 'deploy-other'), false);
});

test('帮助文本从配置生成', () => {
  const text = renderHelp('开发助理', [
    cmd({ id: 'deploy', triggers: ['部署'], description: '发布最近一个待确认的改动' }),
    cmd({ id: 'review', kind: 'prompt', triggers: ['/review'], prompt: '审查 {args}', description: '审查改动' }),
  ]);
  assert.match(text, /开发助理 · 可用指令/);
  assert.match(text, /`部署` — 发布最近一个待确认的改动/);
  assert.match(text, /`\/review` — 审查改动/);
});
