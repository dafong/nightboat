/**
 * 服务入口：加载配置 → 起存储 → 起运行时 → 按绑定里的 appId 拉起渠道。
 * 一个进程可以同时服务多个飞书应用（不同机器人），每个应用一个长连接。
 */
import { join } from 'node:path';
import { readdir, rm } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { loadConfig } from './config.js';
import { Registry } from './registry.js';
import { openStore } from './store.js';
import { Runtime } from './runtime.js';
import { startFeishuGateway } from './feishu/gateway.js';
import { onApprovalDecided } from './workflow.js';
import { startConsole } from './console/server.js';
import { syncDshProfile } from './dsh-profile.js';

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ level, time: new Date().toISOString(), msg, ...extra }));

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

/** appId → 环境变量名：FEISHU_APP_SECRET_CLI_A926A266B9B8DBD6 */
function secretEnvName(appId: string): string {
  return `FEISHU_APP_SECRET_${appId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function repoSources(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('NIGHTBOAT_REPO_') || !value) continue;
    out[key.slice('NIGHTBOAT_REPO_'.length).toLowerCase().replace(/_/g, '-')] = value;
  }
  return out;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const registry = new Registry(config);

  const dataDir = env('NIGHTBOAT_DATA', '.data');
  await mkdir(dataDir, { recursive: true });
  const store = openStore(join(dataDir, 'nightboat.db'));
  await store.init();

  // 启动清理：删掉不再需要的工作区（只保留待发布的）
  {
    const awaiting = new Set(
      (await store.listTasks(200))
        .filter((task) => task.status === 'awaiting_approval')
        .map((task) => `task-${task.id}`),
    );
    const root = join(dataDir, 'tasks');
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !entry.name.startsWith('task-')) continue;
      if (awaiting.has(entry.name)) continue;
      await rm(join(root, entry.name), { recursive: true, force: true }).catch(() => {});
    }
  }

  const requeued = await store.requeueInterrupted();
  if (requeued > 0) log('warn', '上次未跑完的任务已放回队列', { count: requeued });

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

  const appIds = [
    ...new Set(
      config.bindings
        .filter((binding) => binding.channel === 'feishu' && binding.channelKey.appId)
        .map((binding) => binding.channelKey.appId as string),
    ),
  ];
  if (appIds.length === 0) log('warn', '没有飞书渠道绑定，只启动管理界面与 CLI');

  const workflowDeps = { store, runtime, registry, log };

  const gateways: Awaited<ReturnType<typeof startFeishuGateway>>[] = [];
  for (const appId of appIds) {
    const secret = env(secretEnvName(appId));
    gateways.push(
      await startFeishuGateway({
        appId,
        appSecret: secret,
        registry,
        runtime,
        store,
        log,
        onApprovalDecided: (approvalId, approved) => onApprovalDecided(workflowDeps, approvalId, approved),
      }),
    );
  }

  const gatewayByApp = new Map<string, (typeof gateways)[number]>();
  appIds.forEach((appId, index) => gatewayByApp.set(appId, gateways[index]!));

  runtime.setApprovalHandler(async (approval) => {
    const appId = (approval.channel_key ?? '').split(':')[0] ?? '';
    const gateway = gatewayByApp.get(appId);
    return gateway ? gateway.onApprovalNeeded(approval) : null;
  });

  // 审批超时：到期自动拒绝，并让流程终止
  const sweeper = setInterval(async () => {
    for (const approval of await store.listExpiredApprovals().catch(() => [])) {
      await store.decideApproval(approval.id, 'denied', 'system:timeout').catch(() => {});
      await onApprovalDecided(workflowDeps, approval.id, false).catch(() => {});
      log('warn', '审批超时自动拒绝', { approvalId: approval.id });
    }
  }, 60_000);

  const patched = syncDshProfile(config, process.env.DSH_HOME_DIR);
  if (patched) log('info', '已同步 DSH 模型配置', { path: patched, providers: config.providers.length });

  const consolePort = Number(process.env.CONSOLE_PORT ?? 0);
  const consoleToken = process.env.CONSOLE_TOKEN ?? '';
  const consoleHandle =
    consolePort > 0
      ? startConsole(
          {
            store,
            registry,
            runtime,
            token: consoleToken,
            log,
            onTaskChanged: async (taskId: number) => {
              const task = await store.getTask(taskId);
              if (!task) return;
              const appId = (task.channel_key ?? '').split(':')[0] ?? '';
              const gateway = gatewayByApp.get(appId);
              if (gateway) await gateway.refreshTaskCard(task);
            },
          },
          consolePort,
        )
      : null;

  log('info', 'nightboat 启动', {
    apps: appIds.length,
    agents: config.agents.length,
    workflows: config.workflows.length,
    console: consolePort > 0 ? consolePort : 'off',
  });

  const shutdown = async () => {
    log('info', '正在退出');
    clearInterval(sweeper);
    consoleHandle?.stop();
    for (const gateway of gateways) gateway.stop();
    await store.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
