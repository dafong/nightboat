#!/usr/bin/env node
/**
 * Nightboat CLI
 *   nb agents                              列出 Agent 与能力
 *   nb discover --capability <cap> [--repo] 按能力找人
 *   nb run --agent <id> "任务"              执行一个任务
 *   nb ask --question "…" [--agent|--capability]  向别的 Agent 求助
 *   nb notes [关键词]                       查记忆
 */
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { loadConfig } from './config.js';
import { Registry } from './registry.js';
import { openStore } from './store.js';
import { Runtime } from './runtime.js';
import { askAgent, MAX_DEPTH } from './messaging.js';
import { decideApproval } from './approval.js';
import { advanceRun, findWorkflow, onApprovalDecided, startRun } from './workflow.js';
import { publishTask, requestDeployApproval } from './publish.js';

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ level, time: new Date().toISOString(), msg, ...extra }));

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

/** 仓库源：NIGHTBOAT_REPO_CLOTH_MANAGER=file:///opt/git/cloth-manager.git */
function repoSources(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('NIGHTBOAT_REPO_') || !value) continue;
    out[key.slice('NIGHTBOAT_REPO_'.length).toLowerCase().replace(/_/g, '-')] = value;
  }
  return out;
}

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = 'true';
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

async function context() {
  const config = loadConfig();
  const registry = new Registry(config);
  const dataDir = env('NIGHTBOAT_DATA', '.data');
  await mkdir(dataDir, { recursive: true });
  const store = openStore(join(dataDir, 'nightboat.db'));
  await store.init();
  const runtime = new Runtime({
    config,
    registry,
    store,
    repoSources: repoSources(),
    workspaceRoot: join(dataDir, 'tasks'),
    executor: {
      bin: env('DSH_BIN', '/opt/echo-agent/dsh/node_modules/.bin/dsh'),
      home: env('DSH_HOME_DIR', '/opt/echo-agent/dsh-home'),
      apiKey: env('AGENT_API_KEY'),
      baseUrl: env('AGENT_BASE_URL', 'https://tokenapi.happyelements.net/v1'),
      defaultTimeoutMs: 20 * 60_000,
    },
    log,
  });
  return { config, registry, store, runtime };
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? 'help';

  if (command === 'help' || command === '--help') {
    console.log(`用法:
  nb agents                              列出 Agent 与能力
  nb discover --capability <cap> [--repo] 按能力找人
  nb run --agent <id> "任务"              执行一个任务
  nb ask --question "…" [--agent|--capability] [--from]  向别的 Agent 求助
  nb recall "关键词" [--owner] [--tags]   检索记忆（笔记区自动索引）
  nb approvals [--status pending]         列出审批
  nb approve <id> / nb deny <id>          批准 / 拒绝（--by 指定审批人）
  nb flow list|run|status|resume           固定流程
  nb publish <任务id>                      提交 + 推送 + 部署（需 deploy 授权）`);
    return;
  }

  if (command === 'agents') {
    const { registry, config } = await context();
    for (const agent of config.agents) {
      console.log(`- ${agent.id}（${agent.name}）能力: ${registry.capabilitiesOf(agent).join(', ')}`);
    }
    return;
  }

  if (command === 'discover' || command === 'route') {
    const { registry } = await context();
    const capability = flags.capability ?? positional[1];
    if (!capability) throw new Error('用法: nb discover --capability <cap> [--repo]');
    const found = registry.findAgents({
      capability: capability as never,
      repo: flags.repo,
      requireWrite: flags.write === 'true',
    });
    if (found.length === 0) {
      console.log(`没有 Agent 具备能力 ${capability}${flags.repo ? `（仓库 ${flags.repo}）` : ''}`);
      return;
    }
    for (const agent of found) console.log(`${agent.id}\t${agent.name}`);
    return;
  }

  if (command === 'notes' || command === 'recall') {
    const { store } = await context();
    const query = flags.query ?? positional.slice(1).join(' ') ?? '';
    const notes = await store.findNotes({
      query: query || undefined,
      tags: flags.tags ? flags.tags.split(',').map((t) => t.trim()).filter(Boolean) : undefined,
      owner: flags.owner,
      limit: Number(flags.limit ?? 10),
    });
    if (notes.length === 0) {
      console.log('没有找到相关记忆');
      await store.close();
      return;
    }
    for (const note of notes) {
      console.log(`## ${note.owner}:${note.path}（tags=${note.tags || '-'}）`);
      console.log(note.content.slice(0, 600));
      console.log();
    }
    await store.close();
    return;
  }

  if (command === 'run') {
    const agentId = flags.agent;
    const prompt = positional.slice(1).join(' ');
    if (!agentId || !prompt) throw new Error('用法: nb run --agent <id> "任务"');
    const { store, runtime } = await context();
    await store.requeueInterrupted();
    const outcome = await runtime.run({
      agentId,
      prompt,
      kind: flags.kind as never,
      model: flags.model,
      cwdOverride: flags.cwd,
    });
    console.log(`\n=== ${outcome.status}（模型 ${outcome.modelUsed}）===\n${outcome.text}`);
    await store.close();
    process.exit(outcome.status === 'failed' ? 1 : 0);
  }

  if (command === 'flow') {
    const sub = positional[1];
    const { store, runtime, registry } = await context();
    const deps = { store, runtime, registry, log };
    const config = registry.config;

    if (!sub || sub === 'list') {
      for (const workflow of config.workflows) {
        console.log(`- ${workflow.id}（${workflow.name}）${workflow.steps.length} 步: ${workflow.steps.map((s) => s.type).join(' → ')}`);
      }
      await store.close();
      return;
    }

    if (sub === 'run') {
      const defId = positional[2];
      if (!defId || !findWorkflow(config, defId)) throw new Error(`没有这个流程: ${defId}`);
      const result = await startRun(deps, defId, flags.input ?? '', 'cli', '');
      console.log(`流程 #${result.runId} ${result.status}${result.approvalId ? `（审批 #${result.approvalId}）` : ''}`);
      await store.close();
      return;
    }

    if (sub === 'status') {
      const runId = Number(positional[2]);
      const run = await store.getRun(runId);
      if (!run) throw new Error(`流程实例不存在: ${runId}`);
      console.log(`#${run.id} ${run.def_id} ${run.status}${run.current_step ? ` @ ${run.current_step}` : ''}`);
      for (const step of await store.listSteps(runId)) {
        console.log(`  - ${step.step_id} [${step.type}] ${step.status}`);
      }
      await store.close();
      return;
    }

    if (sub === 'resume') {
      const runId = Number(positional[2]);
      const result = await advanceRun(deps, runId);
      console.log(`流程 #${runId} ${result.status}`);
      await store.close();
      return;
    }

    throw new Error('用法: nb flow list | run <id> --input "…" | status <runId> | resume <runId>');
  }

  if (command === 'approvals') {
    const { store } = await context();
    const list = await store.listApprovals(flags.status);
    if (list.length === 0) {
      console.log('没有审批记录');
      await store.close();
      return;
    }
    for (const row of list) {
      console.log(`#${row.id}\t${row.status}\t${row.agent_id}\t${row.capability}:${row.scope}\t${row.subject}`);
    }
    await store.close();
    return;
  }

  if (command === 'approve' || command === 'deny') {
    const id = Number(positional[1]);
    if (!id) throw new Error(`用法: nb ${command} <审批单 id>`);
    const { store, runtime, registry } = await context();
    const result = await decideApproval(
      { store, log },
      { approvalId: id, approve: command === 'approve', by: flags.by ?? 'cli' },
    );
    if (result.ok) {
      await onApprovalDecided({ store, runtime, registry, log }, id, command === 'approve').catch(() => {});
    }
    await store.close();
    if (!result.ok) {
      console.error(`处理失败：${result.reason}`);
      process.exit(1);
    }
    console.log(`#${id} 已${command === 'approve' ? '批准' : '拒绝'}`);
    return;
  }

  if (command === 'publish') {
    const id = Number(positional[1]);
    if (!id) throw new Error('用法: nb publish <任务id>');
    const { store, registry, runtime } = await context();
    const task = await store.getTask(id);
    if (!task) throw new Error(`任务不存在: ${id}`);
    const agent = registry.agent(task.agent_id);
    if (!agent) throw new Error(`未注册的 Agent: ${task.agent_id}`);

    const deps = { store, registry, runtime, log };
    const approval = await requestDeployApproval(deps, task, agent);
    if (approval) {
      console.log(`需要审批：#${approval.id}（批准后重新执行 nb publish ${id}）`);
      await store.close();
      return;
    }
    const result = await publishTask(deps, task);
    console.log(result.message);
    await store.close();
    process.exit(result.ok ? 0 : 1);
  }

  if (command === 'ask') {
    const question = flags.question ?? positional.slice(1).join(' ');
    if (!question) throw new Error('用法: nb ask --question "…" [--agent|--capability]');
    const fromAgent = flags.from ?? 'cli';
    const depth = Number(flags.depth ?? process.env.NIGHTBOAT_DEPTH ?? 0);
    if (depth >= MAX_DEPTH) {
      console.error(`求助层级已达上限 ${MAX_DEPTH}`);
      process.exit(2);
    }
    const { store, runtime, registry } = await context();
    const outcome = await askAgent(
      { registry, runtime, store, log },
      { fromAgent, question, toAgent: flags.agent, capability: flags.capability, repo: flags.repo, depth },
    );
    await store.close();
    if (!outcome.ok) {
      console.error(`求助失败：${outcome.reason ?? '未知原因'}`);
      process.exit(1);
    }
    console.log(outcome.answer);
    process.exit(0);
  }

  throw new Error(`未知命令: ${command}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
