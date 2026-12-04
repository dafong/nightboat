import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandsForAgent, expandPrompt, matchCommand, renderHelp } from '../src/commands.js';
import type { AgentDef, CommandDef, PlatformConfig } from '../src/config.js';

const cmd = (partial: Partial<CommandDef> & { id: string; triggers: string[] }): CommandDef => ({
  name: '',
  description: '',
  kind: 'builtin',
  handler: 'help',
  requires: null,
  approval: null,
  prompt: null,
  ...partial,
});

const agent = (commands: CommandDef[], caps: Record<string, unknown> = {}): AgentDef =>
  ({ id: 'a', capabilities: caps, commands } as unknown as AgentDef);

const config = {} as PlatformConfig;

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
  const deploy = cmd({ id: 'deploy', triggers: ['部署'], requires: 'deploy' });
  const help = cmd({ id: 'help', triggers: ['help'] });
  assert.deepEqual(commandsForAgent(config, agent([deploy, help], { memory: {} })).map((c) => c.id), ['help']);
  assert.deepEqual(
    commandsForAgent(config, agent([deploy, help], { deploy: {}, memory: {} })).map((c) => c.id).sort(),
    ['deploy', 'help'],
  );
});

test('生效指令 = 勾选的公共 + 私有，顺序保持', () => {
  const shared = cmd({ id: 'help', triggers: ['help'] });
  const own = cmd({ id: 'review', kind: 'prompt', prompt: '审查 {args}', triggers: ['/review'] });
  assert.deepEqual(commandsForAgent(config, agent([shared, own])).map((c) => c.id), ['help', 'review']);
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
