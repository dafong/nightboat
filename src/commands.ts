/**
 * 指令解析：一个触发词对应一件具体的事。
 * builtin 由平台直接执行（handler 注册在网关），prompt 展开成任务模板。
 */
import type { AgentDef, CommandDef, PlatformConfig } from './config.js';

export interface CommandMatch {
  command: CommandDef;
  args: string;
}

/** 当前 Agent 能用的指令：公共 + 专属；同名触发词由专属覆盖 */
export function commandsForAgent(config: PlatformConfig, agent: AgentDef): CommandDef[] {
  const usable = (c: CommandDef) => !c.requires || c.requires in agent.capabilities;
  const shared = config.commands.filter((c) => c.scope === 'shared' && usable(c));
  const own = config.commands.filter((c) => c.scope === 'agent' && c.agent === agent.id && usable(c));

  const overridden = new Set(own.flatMap((c) => c.triggers.map((t) => t.toLowerCase())));
  return [...own, ...shared.filter((c) => !c.triggers.some((t) => overridden.has(t.toLowerCase())))];
}

/** 整条消息匹配触发词；触发词后面可以跟参数（空格或 #N） */
export function matchCommand(text: string, commands: CommandDef[]): CommandMatch | null {
  const raw = text.trim();
  const lower = raw.toLowerCase();

  const sorted = [...commands].sort((a, b) => {
    const longest = (c: CommandDef) => Math.max(...c.triggers.map((t) => t.length));
    return longest(b) - longest(a);
  });

  for (const command of sorted) {
    for (const trigger of command.triggers) {
      const t = trigger.toLowerCase();
      if (t.startsWith('/')) {
        if (lower === t) return { command, args: '' };
        if (lower.startsWith(t + ' ')) return { command, args: raw.slice(trigger.length).trim() };
        continue;
      }
      if (lower === t) return { command, args: '' };
      const rest = raw.slice(trigger.length);
      if (lower.startsWith(t) && /^[\s#0-9]/.test(rest)) {
        return { command, args: rest.trim().replace(/^#/, '') };
      }
    }
  }
  return null;
}

/** 帮助文本从配置生成，不再手写 */
export function renderHelp(agentName: string, commands: CommandDef[]): string {
  const lines = [`**${agentName} · 可用指令**`, ''];
  const builtin = commands.filter((c) => c.kind === 'builtin');
  const prompt = commands.filter((c) => c.kind === 'prompt');

  if (builtin.length) {
    for (const c of builtin) {
      lines.push(`• \`${c.triggers[0]}\` — ${c.description || c.name}`);
    }
  }
  if (prompt.length) {
    lines.push('', '**快捷指令**');
    for (const c of prompt) {
      lines.push(`• \`${c.triggers[0]}\` — ${c.description || c.prompt?.slice(0, 40) || c.name}`);
    }
  }
  lines.push('', '直接 @ 我说需求，我会处理完给你一张卡片。');
  return lines.join('\n');
}

/** prompt 类指令展开成任务输入 */
export function expandPrompt(command: CommandDef, args: string): string {
  const template = command.prompt ?? '';
  return template.includes('{args}') ? template.replaceAll('{args}', args) : `${template}\n\n${args}`.trim();
}
