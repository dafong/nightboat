/**
 * 工作流引擎：最小状态机（agent_task / human_approval / wait）。
 * 每步落库，进程重启后可从断点继续；人工节点复用审批抽象。
 */
import type { PlatformConfig, WorkflowDef, WorkflowStep } from './config.js';
import type { Store } from './store.js';
import type { Runtime } from './runtime.js';
import { requestApproval } from './approval.js';

export interface WorkflowDeps {
  store: Store;
  runtime: Runtime;
  registry: { config: PlatformConfig; agent(id: string): { id: string } | undefined };
  log: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
}

export function findWorkflow(config: PlatformConfig, id: string): WorkflowDef | undefined {
  return config.workflows.find((workflow) => workflow.id === id);
}

/** 模板渲染：{{input}}、{{stepId.output}} */
export function renderTemplate(template: string, context: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key: string) => context[key] ?? '');
}

function parseTimeout(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value);
  if (!match) return 24 * 3600;
  const n = Number(match[1]);
  return n * { s: 1, m: 60, h: 3600, d: 86400 }[match[2] as 's' | 'm' | 'h' | 'd'];
}

export interface StartResult {
  runId: number;
  status: string;
  approvalId?: number;
}

export async function startRun(deps: WorkflowDeps, defId: string, input: string, channel: string, channelKey: string): Promise<StartResult> {
  const def = findWorkflow(deps.registry.config, defId);
  if (!def) throw new Error(`没有这个流程: ${defId}`);

  const run = await deps.store.createRun({ defId, context: JSON.stringify({ input }) });
  deps.log('info', '流程启动', { runId: run.id, workflow: defId });
  return advanceRun(deps, run.id, channel, channelKey);
}

async function stepState(
  deps: WorkflowDeps,
  runId: number,
): Promise<Map<string, { status: string; output: string | null; approvalId: number | null }>> {
  const steps = await deps.store.listSteps(runId);
  const map = new Map<string, { status: string; output: string | null; approvalId: number | null }>();
  for (const step of steps) {
    const detail = await deps.store.getStep(runId, step.step_id);
    map.set(step.step_id, {
      status: step.status,
      output: step.output,
      approvalId: detail?.approval_id ?? null,
    });
  }
  return map;
}

export async function advanceRun(deps: WorkflowDeps, runId: number, channel = 'cli', channelKey = ''): Promise<StartResult> {
  const run = await deps.store.getRun(runId);
  if (!run) throw new Error(`流程实例不存在: ${runId}`);
  const def = findWorkflow(deps.registry.config, run.def_id);
  if (!def) throw new Error(`流程定义不存在: ${run.def_id}`);

  const context: Record<string, string> = JSON.parse(run.context || '{}');
  const done = await stepState(deps, runId);

  for (const step of def.steps) {
    const state = done.get(step.id);
    if (state?.status === 'done') {
      if (state.output) context[`${step.id}.output`] = state.output;
      continue;
    }

    if (step.type === 'agent_task') {
      if (!state) await deps.store.addStep({ runId, stepId: step.id, type: step.type, status: 'running' });
      else await deps.store.updateStep(runId, step.id, { status: 'running' });
      await deps.store.updateRun(runId, { current_step: step.id });

      const outcome = await deps.runtime.run({
        agentId: step.agent,
        prompt: renderTemplate(step.input, context),
        channel: 'workflow',
        channelKey: `${runId}:${step.id}`,
      });

      if (outcome.status === 'failed') {
        await deps.store.updateStep(runId, step.id, { status: 'failed', output: outcome.text });
        await deps.store.updateRun(runId, { status: 'failed', current_step: step.id });
        return { runId, status: 'failed' };
      }

      context[`${step.id}.output`] = outcome.text;
      await deps.store.updateStep(runId, step.id, { status: 'done', output: outcome.text });
      await deps.store.updateRun(runId, { context: JSON.stringify(context) });
      continue;
    }

    if (step.type === 'human_approval') {
      // 已提交过审批：按审批结果决定继续还是终止，避免重复发单
      if (state?.status === 'awaiting_approval') {
        const existing = state.approvalId ? await deps.store.getApproval(state.approvalId) : null;
        if (existing?.status === 'approved') {
          await deps.store.updateStep(runId, step.id, { status: 'done' });
          await deps.store.updateRun(runId, { status: 'running' });
          continue;
        }
        if (existing && existing.status !== 'pending') {
          await deps.store.updateStep(runId, step.id, { status: 'failed' });
          await deps.store.updateRun(runId, { status: 'rejected', current_step: step.id });
          return { runId, status: 'rejected' };
        }
      }

      const approval = await requestApproval(deps, {
        agent: deps.registry.config.agents.find((a) => a.id === (def.steps.find((s) => s.type === 'agent_task')?.agent ?? ''))!,
        need: { capability: 'workflow', scope: def.id },
        subject: step.subject || `${def.name} 等待审批`,
        taskId: null,
        channel,
        channelKey,
        approvers: step.approvers,
        ttlHours: Math.round(parseTimeout(step.timeout) / 3600),
      });
      if (!state) {
        await deps.store.addStep({
          runId,
          stepId: step.id,
          type: step.type,
          status: 'awaiting_approval',
          approvalId: approval.id,
        });
      } else {
        await deps.store.updateStep(runId, step.id, { status: 'awaiting_approval', approvalId: approval.id });
      }
      await deps.store.updateRun(runId, { status: 'awaiting_approval', current_step: step.id });
      deps.log('info', '流程暂停在人工节点', { runId, step: step.id, approvalId: approval.id });
      return { runId, status: 'awaiting_approval', approvalId: approval.id };
    }

    // wait：不阻塞进程，直接标记完成
    if (!state) await deps.store.addStep({ runId, stepId: step.id, type: step.type, status: 'done' });
    continue;
  }

  await deps.store.updateRun(runId, { status: 'completed', current_step: null });
  deps.log('info', '流程完成', { runId });
  return { runId, status: 'completed' };
}

/** 审批结果回写流程：批准则继续，拒绝则终止 */
export async function onApprovalDecided(deps: WorkflowDeps, approvalId: number, approved: boolean): Promise<void> {
  const step = await deps.store.findStepByApproval(approvalId);
  if (!step) return;

  if (!approved) {
    await deps.store.updateStep(step.run_id, step.step_id, { status: 'failed' });
    await deps.store.updateRun(step.run_id, { status: 'rejected', current_step: step.step_id });
    return;
  }

  await deps.store.updateStep(step.run_id, step.step_id, { status: 'done' });
  await deps.store.updateRun(step.run_id, { status: 'running' });
  await advanceRun(deps, step.run_id);
}
