/**
 * Agent 互通：按能力找到目标 Agent，发起 ask / handoff，记录消息与深度。
 *
 * 形态上是一个 CLI（nb ask），因为 Agent 运行在 dsh 的 shell 环境里，
 * 给它一个命令比给它一个 RPC 更直接：调用后同步拿到对方的结论。
 */
import { randomUUID } from 'node:crypto';
import type { Registry } from './registry.js';
import type { Runtime } from './runtime.js';
import type { Store } from './store.js';

export const MAX_DEPTH = 3;

export interface AskInput {
  /** 发起方 Agent；'cli' 表示人手调用，不做能力校验 */
  fromAgent: string;
  question: string;
  toAgent?: string;
  capability?: string;
  repo?: string;
  /** 当前求助深度，调用一次 +1 */
  depth: number;
}

export interface AskOutcome {
  ok: boolean;
  target: string | null;
  answer: string;
  reason?: string;
}

export interface AskDeps {
  registry: Registry;
  runtime: Runtime;
  store: Store;
  log: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
}

/** 解析求助目标：点名优先，其次按能力路由 */
export function resolveTarget(
  registry: Registry,
  input: Pick<AskInput, 'toAgent' | 'capability' | 'repo'>,
  exclude?: string,
): { id: string } | null {
  if (input.toAgent) {
    const agent = registry.agent(input.toAgent);
    return agent ? { id: agent.id } : null;
  }
  if (!input.capability) return null;
  const found = registry.findAgents({
    capability: input.capability as never,
    repo: input.repo,
    exclude: exclude ? [exclude] : undefined,
  });
  return found[0] ? { id: found[0].id } : null;
}

export async function askAgent(deps: AskDeps, input: AskInput): Promise<AskOutcome> {
  if (!input.question.trim()) return { ok: false, target: null, answer: '', reason: '问题为空' };
  if (input.depth >= MAX_DEPTH) {
    return { ok: false, target: null, answer: '', reason: `求助层级已达上限 ${MAX_DEPTH}，拒绝继续转派` };
  }

  // 发起方必须启用 messaging 能力（人手 CLI 调用除外）
  if (input.fromAgent !== 'cli') {
    const caller = deps.registry.agent(input.fromAgent);
    if (!caller) return { ok: false, target: null, answer: '', reason: `未注册的发起方 ${input.fromAgent}` };
    if (caller.capabilities.messaging === undefined) {
      return { ok: false, target: null, answer: '', reason: `Agent ${input.fromAgent} 没有 messaging 能力` };
    }
  }

  const target = resolveTarget(deps.registry, input, input.fromAgent === 'cli' ? undefined : input.fromAgent);
  if (!target) {
    return {
      ok: false,
      target: null,
      answer: '',
      reason: input.capability
        ? `没有 Agent 具备能力 ${input.capability}${input.repo ? `（仓库 ${input.repo}）` : ''}`
        : '没有找到目标 Agent',
    };
  }
  if (target.id === input.fromAgent) {
    return { ok: false, target: target.id, answer: '', reason: '不能向自己求助' };
  }

  const correlationId = randomUUID();
  await deps.store.createMessage({
    from: input.fromAgent,
    to: target.id,
    kind: 'ask',
    correlationId,
    depth: input.depth,
    payload: { question: input.question, capability: input.capability ?? null, repo: input.repo ?? null },
  });

  deps.log('info', 'Agent 求助', { from: input.fromAgent, to: target.id, depth: input.depth });

  const outcome = await deps.runtime.run({
    agentId: target.id,
    prompt: input.question,
    channel: 'agent',
    channelKey: input.fromAgent,
    sourceKey: correlationId,
    depth: input.depth + 1,
  });

  await deps.store.finishMessage(correlationId, outcome.status === 'failed' ? 'failed' : 'answered', outcome.text);
  return {
    ok: outcome.status !== 'failed',
    target: target.id,
    answer: outcome.text,
    reason: outcome.status === 'failed' ? '对方执行失败' : undefined,
  };
}
