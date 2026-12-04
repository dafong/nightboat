/**
 * 发布：把任务工作区里的改动提交、推送、执行部署脚本。
 * 是平台里唯一会影响线上的一步，调用前必须已有 deploy 授权（审批）。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { AgentDef } from './config.js';
import type { Registry } from './registry.js';
import type { Store, TaskRow, ApprovalRow } from './store.js';
import { hasGrant, requestApproval } from './approval.js';

export interface PublishDeps {
  store: Store;
  registry: Registry;
  log: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
  /** 审批卡片渲染（可选，飞书渠道注入） */
  onApprovalNeeded?: (approval: ApprovalRow) => Promise<string | null>;
}

export interface PublishResult {
  ok: boolean;
  message: string;
  approvalId?: number;
  log?: string;
}

function run(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
  timeoutMs = 10 * 60_000,
): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, timeout: timeoutMs, env: { ...process.env, ...env } });
    let out = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    child.stderr.on('data', (b: Buffer) => (out += b.toString()));
    child.on('error', (err) => resolve({ code: 127, out: String(err) }));
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'nightboat',
  GIT_AUTHOR_EMAIL: 'nightboat@local',
  GIT_COMMITTER_NAME: 'nightboat',
  GIT_COMMITTER_EMAIL: 'nightboat@local',
};

function commitMessage(task: TaskRow): string {
  const firstLine = task.input.split('\n')[0]!.slice(0, 60);
  return `task #${task.id}: ${firstLine}`;
}

/** 发布是否需要先审批：看 agent 是否声明了 deploy 且需要审批 */
export async function requestDeployApproval(
  deps: PublishDeps,
  task: TaskRow,
  agent: AgentDef,
): Promise<ApprovalRow | null> {
  const repo = agent.capabilities.repo?.repo ?? '*';
  const need = { capability: 'deploy', scope: repo };
  if (await hasGrant(deps, agent.id, need)) return null;

  const approval = await requestApproval(deps, {
    agent,
    need,
    subject: `${agent.name} 申请发布（${repo}）`,
    taskId: task.id,
    channel: task.channel,
    channelKey: task.channel_key,
    ttlHours: 2,
  });
  const cardId = await deps.onApprovalNeeded?.(approval).catch(() => null);
  if (cardId) await deps.store.setApprovalCard(approval.id, cardId);
  return approval;
}

export async function publishTask(deps: PublishDeps, task: TaskRow): Promise<PublishResult> {
  const agent = deps.registry.agent(task.agent_id);
  if (!agent) return { ok: false, message: `未注册的 Agent: ${task.agent_id}` };

  const script = agent.capabilities.deploy?.script;
  if (!script) return { ok: false, message: `${agent.name} 没有 deploy 能力` };

  const workspace = task.workspace;
  if (!workspace || !existsSync(workspace)) {
    return { ok: false, message: '工作区已不存在（可能已被清理），无法发布' };
  }

  // 1. 提交
  const add = await run('git', ['add', '-A'], workspace, GIT_ENV);
  if (add.code !== 0) return { ok: false, message: `git add 失败：${add.out.slice(-300)}` };

  const status = await run('git', ['status', '--porcelain'], workspace, GIT_ENV);
  if (status.out.trim()) {
    const commit = await run('git', ['commit', '-m', commitMessage(task)], workspace, GIT_ENV);
    if (commit.code !== 0) return { ok: false, message: `提交失败：${commit.out.slice(-300)}` };
  }

  // 2. 同步远端（别人可能已经推过）
  await run('git', ['fetch', 'origin'], workspace, GIT_ENV);
  const branch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], workspace, GIT_ENV);
  const branchName = branch.out.trim() || 'master';
  const rebase = await run('git', ['rebase', `origin/${branchName}`], workspace, GIT_ENV);
  if (rebase.code !== 0) {
    await run('git', ['rebase', '--abort'], workspace, GIT_ENV);
    return { ok: false, message: `与远端冲突，已回滚本地变基：${rebase.out.slice(-300)}` };
  }

  // 3. 推送
  const push = await run('git', ['push', 'origin', `HEAD:${branchName}`], workspace, GIT_ENV);
  if (push.code !== 0) return { ok: false, message: `推送失败：${push.out.slice(-300)}` };

  // 4. 构建（可选）
  const buildCmd = agent.capabilities.deploy?.build;
  if (buildCmd) {
    const build = await run('bash', ['-lc', buildCmd], workspace, { ...GIT_ENV, CI: '1' });
    if (build.code !== 0) {
      const tail = build.out.trim().split('\n').slice(-8).join('\n');
      await deps.store.updateTask(task.id, { status: 'failed', error: `构建失败：${tail.slice(-400)}` });
      return { ok: false, message: `构建失败：${tail.slice(-300)}`, log: tail };
    }
  }

  // 5. 打包
  const tarball = `/tmp/nightboat-release-${task.id}-${Date.now()}.tgz`;
  const pack = await run(
    'tar',
    ['czf', tarball, '--exclude=node_modules', '--exclude=.git', '--exclude=.data', '.'],
    workspace,
    GIT_ENV,
  );
  if (pack.code !== 0) return { ok: false, message: `打包失败：${pack.out.slice(-300)}` };

  // 6. 部署
  const deploy = await run('sudo', ['-n', 'bash', script, tarball], workspace, GIT_ENV);
  const tail = deploy.out.trim().split('\n').slice(-6).join('\n');

  await deps.store.updateTask(task.id, {
    status: deploy.code === 0 ? 'done' : 'failed',
    error: deploy.code === 0 ? null : `部署失败：${tail.slice(-400)}`,
  });
  await deps.store.audit({
    actorType: 'platform',
    actorId: 'publish',
    action: 'task.publish',
    entity: 'task',
    entityId: String(task.id),
    detail: { ok: deploy.code === 0, branch: branchName, tail },
  });

  deps.log(deploy.code === 0 ? 'info' : 'error', '发布完成', {
    taskId: task.id,
    ok: deploy.code === 0,
    tail: tail.slice(-300),
  });

  return {
    ok: deploy.code === 0,
    message: deploy.code === 0 ? `已发布到 ${branchName}` : `部署失败：${tail.slice(-300)}`,
    log: tail,
  };
}
