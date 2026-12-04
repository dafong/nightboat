/**
 * 审批：平台内的抽象，渲染交给渠道。
 *
 * 流程：Agent 缺授权 → 建 ApprovalRequest → 渠道发卡片 → 人点批准/拒绝
 *      → 写入限时 grant（或标记拒绝）→ 任务继续 / 终止。
 */
import { repoShortName, type AgentDef } from './config.js';
import type { Store, ApprovalRow } from './store.js';

export interface ApprovalDeps {
  store: Store;
  log: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
}

export interface ApprovalNeed {
  capability: string;
  scope: string;
}

/** 从 policy.requireApproval 里解析出需要审批的能力（"repo:write" 这种带后缀的取冒号前） */
export function approvalNeeds(agent: AgentDef): ApprovalNeed[] {
  const repoName = agent.capabilities.repo ? repoShortName(agent.capabilities.repo.url) : '*';
  return agent.policy.requireApproval.map((rule) => {
    const [capability, qualifier] = rule.split(':');
    return { capability: capability!, scope: qualifier === 'write' ? repoName : '*' };
  });
}

/** 当前是否已有有效授权 */
export async function hasGrant(deps: ApprovalDeps, agentId: string, need: ApprovalNeed): Promise<boolean> {
  const grant = await deps.store.activeGrant(agentId, need.capability, need.scope);
  return Boolean(grant);
}

export interface RequestApprovalInput {
  agent: AgentDef;
  need: ApprovalNeed;
  subject: string;
  taskId: number | null;
  channel: string | null;
  channelKey: string | null;
  approvers?: string[];
  ttlHours?: number;
}

export async function requestApproval(deps: ApprovalDeps, input: RequestApprovalInput): Promise<ApprovalRow> {
  const approval = await deps.store.createApproval({
    taskId: input.taskId,
    agentId: input.agent.id,
    capability: input.need.capability,
    scope: input.need.scope,
    subject: input.subject,
    approvers: (input.approvers ?? []).join(',') || null,
    channel: input.channel,
    channelKey: input.channelKey,
    ttlHours: input.ttlHours ?? 8,
  });
  deps.log('info', '发起审批', {
    approvalId: approval.id,
    agent: input.agent.id,
    capability: input.need.capability,
    scope: input.need.scope,
  });
  return approval;
}

export interface DecideResult {
  ok: boolean;
  approval: ApprovalRow | null;
  reason?: string;
}

/** 人（或审批 Agent）做出决定；批准时写入限时授权 */
export async function decideApproval(
  deps: ApprovalDeps,
  input: { approvalId: number; approve: boolean; by: string },
): Promise<DecideResult> {
  const approval = await deps.store.getApproval(input.approvalId);
  if (!approval) return { ok: false, approval: null, reason: '审批不存在' };
  if (approval.status !== 'pending') return { ok: false, approval, reason: `该审批已是 ${approval.status}` };

  const status = input.approve ? 'approved' : 'denied';
  await deps.store.decideApproval(approval.id, status, input.by);

  if (input.approve) {
    await deps.store.addGrant({
      agentId: approval.agent_id,
      capability: approval.capability,
      scope: approval.scope,
      grantedBy: input.by,
      expiresAt: approval.expires_at,
    });
  }

  deps.log('info', '审批完成', { approvalId: approval.id, status, by: input.by });
  const updated = await deps.store.getApproval(approval.id);
  return { ok: true, approval: updated };
}
