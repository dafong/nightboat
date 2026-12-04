/**
 * 运行时：准备隔离工作区 → 调用执行器 → 落结果。
 * M0 只有"回答 / 有改动"两种结局，审批与发布在后面阶段接。
 */
import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { AgentDef, PlatformConfig, TaskKind } from './config.js';
import { parseUseModel, runAgentTask, type ExecutorConfig, type RunResult } from './executor.js';
import type { Registry } from './registry.js';
import type { ApprovalRow, Store, TaskRow } from './store.js';
import { approvalNeeds, hasGrant, requestApproval } from './approval.js';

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
  /** 需要审批时，由渠道负责渲染并发出（返回卡片消息 id） */
  onApprovalNeeded?: (approval: ApprovalRow) => Promise<string | null>;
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
  /** 求助深度，防止 Agent 之间循环转派 */
  depth?: number;
  /** 消息发送者的 open_id（飞书渠道），用于判定 owner */
  sender?: string;
}

export interface TaskOutcome {
  task: TaskRow;
  status: 'answered' | 'awaiting_approval' | 'failed';
  text: string;
  modelUsed: string;
  exitCode?: number;
  /** 等待审批时的审批单 id */
  approvalId?: number;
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

/** 给 Agent 的协作说明：怎么找别的 Agent、怎么求助 */
function collaborationHint(cliPath: string): string {
  return [
    '【协作】遇到超出你能力的事（需要写代码、需要权限、需要别的资料），可以调用平台命令：',
    `  查看谁有能力：node ${cliPath} discover --capability repo --repo <仓库名>`,
    `  向对方提问：  node ${cliPath} ask --from <你的 agent id> --capability <能力> --repo <仓库名> --question "..."`,
    `  也可以点名：  node ${cliPath} ask --from <你的 agent id> --agent <对方 id> --question "..."`,
    '命令会同步返回对方的结论；不要向自己求助，也不要循环转派超过 3 层。',
  ].join('\n');
}

/** 组装给执行器的提示词：persona + 任务 + 笔记区 + 协作 */
function buildPrompt(agent: AgentDef, prompt: string, notesDir: string | null, cliPath: string): string {
  const parts: string[] = [];
  if (agent.persona.trim()) parts.push(agent.persona.trim());
  parts.push(prompt);
  if (notesDir) {
    parts.push(
      `【笔记区】${notesDir} 是可读写的持久目录，不参与 git、任务结束不会被清理。` +
        '需要反复用的脚本、结论可以写在这里。',
    );
  }
  if (agent.capabilities.self !== undefined) {
    parts.push(
      [
        '【自我配置】你可以用平台接口调整自己的回答方式、追加提示词、写记忆；',
        '用 $NIGHTBOAT_SELF_TOKEN 鉴权，$NIGHTBOAT_PLATFORM_URL 是服务地址：',
        '  curl -s "$NIGHTBOAT_PLATFORM_URL/api/self" -H "x-self-token: $NIGHTBOAT_SELF_TOKEN"',
        '  curl -s -X PATCH "$NIGHTBOAT_PLATFORM_URL/api/self/answer" -H "x-self-token: $NIGHTBOAT_SELF_TOKEN" -H "content-type: application/json" -d \'{"showVerification":false}\'',
        '  curl -s -X POST "$NIGHTBOAT_PLATFORM_URL/api/self/persona" -H "x-self-token: $NIGHTBOAT_SELF_TOKEN" -H "content-type: application/json" -d \'{"text":"…"}\'',
        '  curl -s -X POST "$NIGHTBOAT_PLATFORM_URL/api/self/notes" -H "x-self-token: $NIGHTBOAT_SELF_TOKEN" -H "content-type: application/json" -d \'{"path":"deploy.md","content":"…"}\'',
        '返回 pending=true 表示已发起审批，不要重复提交。',
      ].join('\n'),
    );
  }

  if (agent.answer) {
    const rules = agent.answer.style === 'concise'
      ? [
          '【回答方式】只回答被问的那件事，先给结论。',
          agent.answer.evidence ? '' : '不要罗列证据、检索过程、文件行号，也不要在正文里写"我查了哪些文件"。',
          agent.answer.showVerification ? '' : '不要汇报自测、构建、测试是否通过——全通过是应该的，没人关心；只有失败时才说明失败原因。',
          `正文控制在 ${agent.answer.docThreshold} 字以内；确实需要更多篇幅时，把细节整理成结构化文档（如被要求），正文只留结论和要点。`,
        ]
      : ['【回答方式】可以把过程和依据写清楚，但结论放最前面。'];
    parts.push(rules.filter(Boolean).join('\n'));
  }
  if (agent.capabilities.memory !== undefined && notesDir) {
    parts.push(
      [
        '【记忆】笔记区里写过的文件会被平台自动索引。要找回以前写过的东西：',
        `  node ${cliPath} recall "关键词"`,
        '需要长期保留的结论/脚本，直接写到笔记区即可，不用额外登记。',
      ].join('\n'),
    );
  }
  if (agent.capabilities.messaging !== undefined) parts.push(collaborationHint(cliPath));
  return parts.join('\n\n---\n\n');
}

interface SlotWaiter {
  resolve: () => void;
}

/** 按 Agent 的并发上限排队：占满后任务停在 queued，空出槽位再开始 */
export class ConcurrencyGate {
  private running = new Map<string, number>();
  private waiting = new Map<string, SlotWaiter[]>();

  async acquire(agentId: string, limit: number): Promise<void> {
    const running = this.running.get(agentId) ?? 0;
    if (running < limit) {
      this.running.set(agentId, running + 1);
      return;
    }
    await new Promise<void>((resolve) => {
      const queue = this.waiting.get(agentId) ?? [];
      queue.push({ resolve });
      this.waiting.set(agentId, queue);
    });
  }

  release(agentId: string): void {
    const queue = this.waiting.get(agentId) ?? [];
    const next = queue.shift();
    if (queue.length > 0) this.waiting.set(agentId, queue);
    else this.waiting.delete(agentId);
    if (next) next.resolve();
    else this.running.set(agentId, Math.max(0, (this.running.get(agentId) ?? 1) - 1));
  }

  active(agentId: string): number {
    return this.running.get(agentId) ?? 0;
  }
}

export class Runtime {
  private approvalHandler?: (approval: ApprovalRow) => Promise<string | null>;
  private gate = new ConcurrencyGate();

  constructor(private readonly deps: RuntimeDeps) {}

  /** 在已有工作区里执行一次任务（不新建任务、不准备 workspace），用于冲突解决这类内部步骤 */
  async runInWorkspace(input: {
    agentId: string;
    cwd: string;
    prompt: string;
    timeoutMs?: number;
  }): Promise<RunResult> {
    const agent = this.deps.registry.agent(input.agentId);
    if (!agent) throw new Error(`未注册的 Agent: ${input.agentId}`);
    const model = this.deps.registry.pickModel(agent, 'edit');
    const executor = {
      ...this.deps.executor,
      bin: agent.harness.bin ?? this.deps.executor.bin,
      home: agent.harness.home ?? this.deps.executor.home,
    };
    return runAgentTask(executor, {
      cwd: input.cwd,
      prompt: input.prompt,
      model: model.model,
      permissionMode: 'workspace-write',
      sessionId: null,
      timeoutMs: input.timeoutMs ?? 10 * 60_000,
      onLog: (line) => this.deps.log('info', `[${agent.id}] ${line}`),
    });
  }

  /** 渠道创建后注入：由它负责把审批单渲染成卡片并发出去 */
  setApprovalHandler(fn: (approval: ApprovalRow) => Promise<string | null>): void {
    this.approvalHandler = fn;
  }

  /** 为任务准备工作区：有 repo 能力就 clone，否则用空目录 */
  private async prepareWorkspace(agent: AgentDef, taskId: number): Promise<string> {
    const dir = join(this.deps.workspaceRoot, `task-${taskId}`);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });

    const repo = agent.capabilities.repo;
    if (!repo) return dir;

    const source = repo.url;
    if (!source) {
      this.deps.log('warn', '仓库能力缺少地址，使用空工作区', { agent: agent.id });
      return dir;
    }

    const cloneArgs = ['clone', '--depth', '1'];
    if (repo.mode === 'read' && repo.sparse) cloneArgs.push('--no-checkout');
    const clone = await git(dir, [...cloneArgs, source, 'repo']);
    if (clone.code !== 0) throw new Error(`clone ${repo.url} 失败: ${clone.out.slice(0, 300)}`);

    const workdir = join(dir, 'repo');
    if (repo.mode === 'read' && repo.sparse) {
      await git(workdir, ['sparse-checkout', 'init', '--cone']);
      const sparse = await git(workdir, ['sparse-checkout', 'set', repo.sparse]);
      if (sparse.code !== 0) throw new Error(`稀疏检出失败: ${sparse.out.slice(0, 300)}`);
      await git(workdir, ['checkout', '-q']);
    }
    return workdir;
  }

  /** 把笔记目录里的文本文件索引进 DB，供 recall 检索 */
  private async indexNotes(agent: AgentDef, notesDir: string): Promise<number> {
    let indexed = 0;
    try {
      const entries = await readdir(notesDir, { recursive: true, withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const full = join(entry.parentPath ?? notesDir, entry.name);
        const info = await stat(full);
        if (info.size === 0 || info.size > 200_000) continue;
        const content = await readFile(full, 'utf8').catch(() => null);
        if (content === null || content.includes('\u0000')) continue; // 跳过二进制
        const relative = full.slice(notesDir.length + 1);
        await this.deps.store.saveNote({ owner: agent.id, path: relative, content });
        indexed += 1;
      }
    } catch (err) {
      this.deps.log('warn', '笔记索引失败', { agent: agent.id, error: String(err) });
    }
    return indexed;
  }

  /** 只读仓库：任务结束把改动丢掉，避免误判成"待确认" */
  private async discardChanges(cwd: string): Promise<void> {
    if (!existsSync(join(cwd, '.git'))) return;
    await git(cwd, ['reset', '--hard', 'HEAD']);
    await git(cwd, ['clean', '-fdq']);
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

    const selfToken = randomUUID();
    const task = await this.deps.store.createTask({
      agentId: agent.id,
      channel: request.channel ?? 'cli',
      channelKey: request.channelKey ?? '',
      sourceKey: request.sourceKey ?? null,
      input: request.prompt,
      model: model.id,
      sender: request.sender ?? null,
      selfToken,
    });

    request.onTask?.(task);

    // 审批闸门：只看执行期需要的能力；deploy 在点「发布」时单独审批
    for (const need of approvalNeeds(agent)) {
      if (need.capability === 'deploy') continue;
      if (await hasGrant(this.deps, agent.id, need)) continue;
      const approval = await requestApproval(this.deps, {
        agent,
        need,
        subject: `${agent.name} 申请 ${need.capability} 权限（${need.scope}）`,
        taskId: task.id,
        channel: request.channel ?? 'cli',
        channelKey: request.channelKey ?? '',
      });
      await this.deps.store.updateTask(task.id, { status: 'awaiting_approval', error: `等待审批 #${approval.id}` });
      const renderer = this.approvalHandler ?? this.deps.onApprovalNeeded;
      const cardId = await renderer?.(approval).catch(() => null);
      if (cardId) await this.deps.store.setApprovalCard(approval.id, cardId);
      return { task, status: 'awaiting_approval', text: '', modelUsed: model.id, approvalId: approval.id };
    }

    // 并发闸门：占满 agent.policy.concurrency 后任务停在 queued
    await this.gate.acquire(agent.id, agent.policy.concurrency);

    try {
    const cwd = request.cwdOverride ?? (await this.prepareWorkspace(agent, task.id));
    await this.deps.store.updateTask(task.id, { status: 'running', workspace: cwd });

    const notesDir = agent.capabilities.memory ? join(this.deps.workspaceRoot, 'notes', agent.id) : null;
    if (notesDir) await mkdir(notesDir, { recursive: true });

    const cliPath = process.env.NIGHTBOAT_CMD ?? fileURLToPath(new URL('./cli.js', import.meta.url));
    const prompt = buildPrompt(agent, request.prompt, notesDir, cliPath);
    const depth = request.depth ?? Number(process.env.NIGHTBOAT_DEPTH ?? 0);
    // 执行模式里声明了 harness 就用它，否则用环境变量默认
    const executor = {
      ...this.deps.executor,
      bin: agent.harness.bin ?? this.deps.executor.bin,
      home: agent.harness.home ?? this.deps.executor.home,
    };
    const runOnce = (sessionId: string | null, modelLiteral: string): Promise<RunResult> =>
      runAgentTask(executor, {
        cwd,
        prompt,
        model: modelLiteral,
        permissionMode: agent.policy.permissionMode,
        addDirs: notesDir ? [notesDir] : [],
        sessionId,
        timeoutMs: agent.policy.taskTimeoutMin * 60_000,
        extraEnv: {
          NIGHTBOAT_DEPTH: String(depth),
          NIGHTBOAT_CMD: `node ${cliPath}`,
          DSH_PROVIDER: model.provider,
          NIGHTBOAT_SELF_TOKEN: selfToken,
          NIGHTBOAT_PLATFORM_URL: `http://127.0.0.1:${process.env.CONSOLE_PORT ?? '8091'}`,
          NIGHTBOAT_TASK_ID: String(task.id),
        },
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

    // 只读能力的仓库不允许产出改动：先还原，再按纯回答处理
    if (agent.capabilities.repo?.mode === 'read') {
      await this.discardChanges(cwd);
    }
    if (notesDir) {
      const indexed = await this.indexNotes(agent, notesDir);
      if (indexed > 0) this.deps.log('info', '笔记已索引', { agent: agent.id, files: indexed });
    }

    const changes = await this.hasChanges(cwd);
    const status = !result.ok ? 'failed' : changes ? 'awaiting_approval' : 'answered';

    // 任务结束回收工作区：待发布的保留（publish 要用），其余删除
    if (status !== 'awaiting_approval' && !request.cwdOverride) {
      await rm(join(this.deps.workspaceRoot, `task-${task.id}`), { recursive: true, force: true }).catch(() => {});
    }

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
    } finally {
      this.gate.release(agent.id);
    }
  }
}
