/**
 * 发布：把任务工作区里的改动提交、推送、执行部署脚本。
 * 是平台里唯一会影响线上的一步，调用前必须已有 deploy 授权（审批）。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { repoShortName, type AgentDef } from './config.js';
import type { Registry } from './registry.js';
import type { Store, TaskRow, ApprovalRow } from './store.js';
import type { Runtime } from './runtime.js';
import { hasGrant, requestApproval } from './approval.js';

export interface PublishDeps {
  store: Store;
  registry: Registry;
  /** 冲突解决要用到执行器 */
  runtime?: Runtime;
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
  const repo = agent.capabilities.repo ? repoShortName(agent.capabilities.repo.url) : '*';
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

/**
 * 变基冲突交给 Agent 解决：让它读冲突、理解两边意图后合并。
 * 平台只负责校验（没有残留标记）和收尾（git add + rebase --continue）。
 */
export async function resolveConflicts(
  deps: PublishDeps,
  agent: AgentDef,
  workspace: string,
  task: TaskRow,
): Promise<{ ok: boolean; message: string }> {
  if (!deps.runtime) return { ok: false, message: '没有可用的执行器' };

  const conflicted = await run('git', ['diff', '--name-only', '--diff-filter=U'], workspace, GIT_ENV);
  const files = conflicted.out.split('\n').map((l) => l.trim()).filter(Boolean);
  if (files.length === 0) return { ok: false, message: '没有找到冲突文件' };

  deps.log('warn', '变基冲突，交给 Agent 解决', { taskId: task.id, files });
  const prompt = [
    '仓库正处于 git rebase 冲突状态。你的任务是解决冲突，不要做其它改动。',
    `冲突文件：${files.join(', ')}`,
    '要求：',
    '1. 阅读每个冲突文件里的 <<<<<<< / ======= / >>>>>>> 标记，理解两边各自的意图；',
    '2. 合并成一个同时保留两边意图的结果，删除所有冲突标记；',
    '3. 只改冲突文件，不要顺手改别的；不要执行 git 命令，也不要提交。',
    '完成后用一句话说明你是怎么合并的。',
  ].join('\n');

  const result = await deps.runtime.runInWorkspace({
    agentId: agent.id,
    cwd: workspace,
    prompt,
    timeoutMs: 8 * 60_000,
  });
  if (result.ok === false && !result.text) return { ok: false, message: 'Agent 执行失败' };

  // 校验：不能残留冲突标记
  const markers = await run('git', ['grep', '-n', '-e', '<<<<<<<', '-e', '>>>>>>>'], workspace, GIT_ENV);
  if (markers.code === 0) {
    return { ok: false, message: `仍有冲突标记残留：${markers.out.split('\n')[0] ?? ''}` };
  }

  const add = await run('git', ['add', '-A'], workspace, GIT_ENV);
  if (add.code !== 0) return { ok: false, message: 'git add 失败' };
  deps.log('info', '冲突已由 Agent 解决', { taskId: task.id, summary: result.text.slice(0, 120) });
  return { ok: true, message: result.text.slice(0, 200) };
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
  let rebase = await run('git', ['rebase', `origin/${branchName}`], workspace, GIT_ENV);
  if (rebase.code !== 0) {
    const resolved = await resolveConflicts(deps, agent, workspace, task);
    if (!resolved.ok) {
      await run('git', ['rebase', '--abort'], workspace, GIT_ENV);
      return { ok: false, message: `与远端冲突，自动解决失败已回滚：${resolved.message}` };
    }
    rebase = await run('git', ['rebase', '--continue'], workspace, { ...GIT_ENV, GIT_EDITOR: 'true' });
    if (rebase.code !== 0) {
      await run('git', ['rebase', '--abort'], workspace, GIT_ENV);
      return { ok: false, message: `冲突已处理但变基未完成：${rebase.out.slice(-300)}` };
    }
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

  // 6. 部署（本地 sudo 或远端 ssh）
  const targetHost = agent.capabilities.deploy?.target;
  let deploy: { code: number; out: string };
  if (targetHost) {
    const uploadDir = agent.capabilities.deploy?.uploadDir ?? '/tmp';
    const remotePath = `${uploadDir}/nightboat-${task.id}-${Date.now()}.tgz`;
    const upload = await run('scp', ['-q', tarball, `${targetHost}:${remotePath}`], workspace, GIT_ENV);
    if (upload.code !== 0) return { ok: false, message: `上传发布包失败：${upload.out.slice(-300)}` };
    deploy = await run('ssh', ['-o', 'BatchMode=yes', targetHost, `sudo -n bash ${script} ${remotePath}`], workspace, GIT_ENV);
    await run('ssh', ['-o', 'BatchMode=yes', targetHost, `rm -f ${remotePath}`], workspace, GIT_ENV);
  } else {
    deploy = await run('sudo', ['-n', 'bash', script, tarball], workspace, GIT_ENV);
  }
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
