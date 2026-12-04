/**
 * Agent 自我配置：改回答方式、追加提示词、记笔记。
 * 软改动（笔记）直接生效；硬改动（回答方式/提示词）默认走审批，
 * 发起人是该 Agent 的 owner 时直接生效。
 */
import type { AgentDef, AnswerProfile } from './config.js';
import type { Registry } from './registry.js';
import type { Store, TaskRow, ApprovalRow } from './store.js';

export interface SelfDeps {
  store: Store;
  registry: Registry;
  log: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
  onApprovalNeeded?: (approval: ApprovalRow) => Promise<void>;
}

export type SelfChangeKind = 'answer' | 'persona';

export interface SelfChangeResult {
  applied: boolean;
  approvalId?: number;
  description: string;
}

const ANSWER_KEYS: Array<keyof AnswerProfile> = ['style', 'evidence', 'showVerification', 'maxChars', 'docThreshold'];

function describeAnswerPatch(patch: Record<string, unknown>): string {
  return Object.entries(patch)
    .filter(([k]) => ANSWER_KEYS.includes(k as keyof AnswerProfile))
    .map(([k, v]) => `${k} → ${String(v)}`)
    .join('；');
}

/** 应用一次硬改动 */
export async function applySelfChange(
  deps: SelfDeps,
  agent: AgentDef,
  kind: SelfChangeKind,
  payload: Record<string, unknown>,
): Promise<string> {
  const config = deps.registry.config;
  const identity = config.identities.find((i) => i.id === agent.identityId);
  if (!identity) throw new Error(`身份不存在: ${agent.identityId}`);

  if (kind === 'answer') {
    for (const key of ANSWER_KEYS) {
      if (payload[key] === undefined) continue;
      (identity.answer as unknown as Record<string, unknown>)[key] = payload[key];
    }
  } else if (kind === 'persona') {
    const text = String(payload.text ?? '').trim();
    if (!text) throw new Error('persona 内容为空');
    identity.persona = `${identity.persona.trim()}\n${text}`;
  } else {
    throw new Error(`未知的自改类型: ${kind}`);
  }

  const { saveConfig, loadConfig } = await import('./config.js');
  saveConfig(config);
  deps.registry.reload(loadConfig(config.dir));

  await deps.store.audit({
    actorType: 'agent',
    actorId: agent.id,
    action: `self.${kind}`,
    entity: 'identity',
    entityId: identity.id,
    detail: JSON.stringify(payload).slice(0, 800),
  });

  deps.log('info', 'Agent 自改已生效', { agent: agent.id, kind, identity: identity.id });
  return kind === 'answer' ? describeAnswerPatch(payload) : '追加提示词';
}

/** 发起一次自改：owner 直接生效，其他人走审批 */
export async function requestSelfChange(
  deps: SelfDeps,
  agent: AgentDef,
  task: TaskRow,
  kind: SelfChangeKind,
  payload: Record<string, unknown>,
): Promise<SelfChangeResult> {
  const sender = task.sender ?? '';
  const isOwner = sender.length > 0 && agent.owners.includes(sender);

  if (isOwner) {
    const description = await applySelfChange(deps, agent, kind, payload);
    return { applied: true, description };
  }

  const subject = kind === 'answer'
    ? `修改回答方式：${describeAnswerPatch(payload) || '(空改动)'}`
    : `追加提示词：${String(payload.text ?? '').slice(0, 120)}`;

  const approval = await deps.store.createApproval({
    taskId: task.id,
    agentId: agent.id,
    capability: 'self',
    scope: kind,
    subject,
    approvers: agent.owners.join(',') || null,
    channel: task.channel,
    channelKey: task.channel_key,
    ttlHours: 24,
    payload: JSON.stringify(payload),
  });
  await deps.onApprovalNeeded?.(approval);
  deps.log('info', '发起自改审批', { agent: agent.id, kind, approvalId: approval.id, sender });
  return { applied: false, approvalId: approval.id, description: subject };
}
