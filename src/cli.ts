#!/usr/bin/env node
/**
 * Nightboat CLI（M0）：
 *   nb agents                     列出 Agent 与能力
 *   nb route <cap> [--repo x]     按能力找人
 *   nb run --agent <id> "任务"     跑一个任务（走 dsh）
 *   nb notes [关键词]              查记忆
 */
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { loadConfig } from './config.js';
import { Registry } from './registry.js';
import { openStore } from './store.js';
import { Runtime } from './runtime.js';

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
    const name = key.slice('NIGHTBOAT_REPO_'.length).toLowerCase().replace(/_/g, '-');
    out[name] = value;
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

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? 'help';

  const config = loadConfig();
  const registry = new Registry(config);

  if (command === 'help' || command === '--help') {
    console.log(`用法:
  nb agents                    列出 Agent 与能力
  nb route <cap> [--repo x]    按能力找人
  nb run --agent <id> "任务"    执行一个任务
  nb notes [关键词]             查记忆`);
    return;
  }

  if (command === 'agents') {
    for (const agent of config.agents) {
      const caps = registry.capabilitiesOf(agent).join(', ');
      const repo = agent.capabilities.repo;
      console.log(`- ${agent.id}（${agent.name}）`);
      console.log(`  能力: ${caps}`);
      if (repo) console.log(`  仓库: ${repo.repo} (${repo.mode}${repo.sparse ? `, sparse=${repo.sparse}` : ''})`);
      console.log(`  模型: default=${agent.models.default} allow=${agent.models.allow.join(',')}`);
    }
    return;
  }

  if (command === 'route') {
    const capability = positional[1];
    if (!capability) throw new Error('用法: nb route <capability> [--repo x] [--write]');
    const found = registry.findAgents({
      capability: capability as never,
      repo: flags.repo,
      requireWrite: flags.write === 'true',
    });
    if (found.length === 0) {
      console.log('没有 Agent 具备该能力');
      return;
    }
    for (const agent of found) console.log(`- ${agent.id}（${agent.name}）`);
    return;
  }

  if (command === 'notes') {
    const store = openStore(env('NIGHTBOAT_DB', '.data/nightboat.db'));
    await mkdir('.data', { recursive: true });
    await store.init();
    const notes = await store.findNotes({ query: positional[1] });
    for (const note of notes) console.log(`- ${note.owner}:${note.path}（tags=${note.tags}）`);
    await store.close();
    return;
  }

  if (command === 'run') {
    const agentId = flags.agent;
    const prompt = positional.slice(1).join(' ');
    if (!agentId || !prompt) throw new Error('用法: nb run --agent <id> "任务"');

    await mkdir('.data', { recursive: true });
    const store = openStore(env('NIGHTBOAT_DB', '.data/nightboat.db'));
    await store.init();
    const requeued = await store.requeueInterrupted();
    if (requeued > 0) log('warn', '上次未跑完的任务已放回队列', { count: requeued });

    const runtime = new Runtime({
      config,
      registry,
      store,
      repoSources: repoSources(),
      workspaceRoot: join(process.cwd(), '.data', 'tasks'),
      executor: {
        bin: env('DSH_BIN', '/opt/echo-agent/dsh/node_modules/.bin/dsh'),
        home: env('DSH_HOME_DIR', '/opt/echo-agent/dsh-home'),
        apiKey: env('AGENT_API_KEY'),
        baseUrl: env('AGENT_BASE_URL', 'https://tokenapi.happyelements.net/v1'),
        defaultTimeoutMs: 20 * 60_000,
      },
      log,
    });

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

  throw new Error(`未知命令: ${command}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
