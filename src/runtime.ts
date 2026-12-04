/**
 * 运行时：准备隔离工作区 → 调用执行器 → 落结果。
 * M0 只有"回答 / 有改动"两种结局，审批与发布在后面阶段接。
 */
import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentDef, PlatformConfig, TaskKind } from './config.js';
import { parseUseModel, runAgentTask, type ExecutorConfig, type RunResult } from './executor.js';
import type { Registry } from './registry.js';
import type { Store, TaskRow } from './store.js';

export interface RuntimeDeps {
  config: PlatformConfig;
  registry: Registry;
  store: Store;
  executor: ExecutorConfig;
  /** 工作区根目录 */
  workspaceRoot: string;
  /** 仓库名 → clone 地址；缺失时用空目录（本地试跑） */
  repoSources: Record<string, string>;
  log: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
}

export interface TaskRequest {
  agentId: string;
  prompt: string;
  kind?: TaskKind;
  model?: string;
  channel?: string;
  channelKey?: string;
  sourceKey?: string;
  /** 直接指定工作目录，跳过 clone（本地试跑用） */
  cwdOverride?: string;
  /** 任务建好后立刻回调，便于渠道先发回执卡片 */
  onTask?: (task: TaskRow) => void;
}

export interface TaskOutcome {
  task: TaskRow;
  status: 'answered' | 'awaiting_approval' | 'failed';
  text: string;
  modelUsed: string;
  exitCode?: number;
}

function git(cwd: string, args: string[], timeout = 300_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, timeout });
    let out = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    child.stderr.on('data', (b: Buffer) => (out += b.toString()));
    child.on('error', () => resolve({ code: 127, out: 'git 不可用' }));
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

/** 组装给执行器的提示词：persona + 任务 + 笔记区提示 */
function buildPrompt(agent: AgentDef, prompt: string, notesDir: string | null): string {
  const parts: string[] = [];
  if (agent.persona.trim()) parts.push(agent.persona.trim());
  parts.push(prompt);
  if (notesDir) {
    parts.push(
      `【笔记区】${notesDir} 是可读写的持久目录，不参与 git、任务结束不会被清理。` +
        '需要反复用的脚本、结论可以写在这里。',
    );
  }
  return parts.join('\n\n---\n\n');
}

export class Runtime {
  constructor(private readonly deps: RuntimeDeps) {}

  /** 为任务准备工作区：有 repo 能力就 clone，否则用空目录 */
  private async prepareWorkspace(agent: AgentDef, taskId: number): Promise<string> {
    const dir = join(this.deps.workspaceRoot, `task-${taskId}`);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });

    const repo = agent.capabilities.repo;
    if (!repo) return dir;

    const source = this.deps.repoSources[repo.repo];
    if (!source) {
      this.deps.log('warn', '没有配置仓库源，使用空工作区', { agent: agent.id, repo: repo.repo });
      return dir;
    }

    const cloneArgs = ['clone', '--depth', '1'];
    if (repo.mode === 'read' && repo.sparse) cloneArgs.push('--no-checkout');
    const clone = await git(dir, [...cloneArgs, source, 'repo']);
    if (clone.code !== 0) throw new Error(`clone ${repo.repo} 失败: ${clone.out.slice(0, 300)}`);

    const workdir = join(dir, 'repo');
    if (repo.mode === 'read' && repo.sparse) {
      await git(workdir, ['sparse-checkout', 'init', '--cone']);
      const sparse = await git(workdir, ['sparse-checkout', 'set', repo.sparse]);
      if (sparse.code !== 0) throw new Error(`稀疏检出失败: ${sparse.out.slice(0, 300)}`);
      await git(workdir, ['checkout', '-q']);
    }
    return workdir;
  }

  private async hasChanges(cwd: string): Promise<boolean> {
    if (!existsSync(join(cwd, '.git'))) return false;
    const status = await git(cwd, ['status', '--porcelain']);
    return status.out.trim().length > 0;
  }

  async run(request: TaskRequest): Promise<TaskOutcome> {
    const agent = this.deps.registry.agent(request.agentId);
    if (!agent) throw new Error(`未注册的 Agent: ${request.agentId}`);

    const kind = request.kind ?? this.deps.registry.inferKind({ text: request.prompt });
    const model = this.deps.registry.pickModel(agent, kind, request.model);

    const task = await this.deps.store.createTask({
      agentId: agent.id,
      channel: request.channel ?? 'cli',
      channelKey: request.channelKey ?? '',
      sourceKey: request.sourceKey ?? null,
      input: request.prompt,
      model: model.id,
    });

    request.onTask?.(task);
    const cwd = request.cwdOverride ?? (await this.prepareWorkspace(agent, task.id));
    await this.deps.store.updateTask(task.id, { status: 'running', workspace: cwd });

    const notesDir = agent.capabilities.memory ? join(this.deps.workspaceRoot, 'notes', agent.id) : null;
    if (notesDir) await mkdir(notesDir, { recursive: true });

    const prompt = buildPrompt(agent, request.prompt, notesDir);
    const runOnce = (sessionId: string | null, modelLiteral: string): Promise<RunResult> =>
      runAgentTask(this.deps.executor, {
        cwd,
        prompt,
        model: modelLiteral,
        permissionMode: agent.policy.permissionMode,
        addDirs: notesDir ? [notesDir] : [],
        sessionId,
        timeoutMs: agent.policy.taskTimeoutMin * 60_000,
        onSession: (id) => {
          void this.deps.store.updateTask(task.id, { session_id: id });
        },
        onLog: (line) => this.deps.log('info', `[${agent.id}#${task.id}] ${line}`),
      });

    let result = await runOnce(null, model.model);

    // Agent 主动要求换模型：同会话续跑，上下文不丢
    const requested = result.ok ? parseUseModel(result.text) : null;
    if (requested) {
      try {
        const next = this.deps.registry.pickModel(agent, kind, requested);
        this.deps.log('info', '按 Agent 要求换模型续跑', { taskId: task.id, from: model.id, to: next.id });
        result = await runOnce(result.sessionId, next.model);
        model.id = next.id;
        model.model = next.model;
      } catch (err) {
        this.deps.log('warn', '换模型被拒绝', { error: String(err) });
      }
    }

    const changes = await this.hasChanges(cwd);
    const status = !result.ok ? 'failed' : changes ? 'awaiting_approval' : 'answered';

    await this.deps.store.updateTask(task.id, {
      status,
      summary: result.ok ? result.text : null,
      error: result.ok ? null : result.stderr.slice(-500) || `退出码 ${result.exitCode}`,
      model_used: model.id,
    });
    await this.deps.store.audit({
      actorType: 'agent',
      actorId: agent.id,
      action: 'task.run',
      entity: 'task',
      entityId: String(task.id),
      detail: { status, model: model.id, hasChanges: changes },
    });

    return { task, status, text: result.text, modelUsed: model.id, exitCode: result.exitCode };
  }
}
