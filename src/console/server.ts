/**
 * 管理界面：单个 HTTP 服务，提供 JSON API 与静态页面。
 * 启动时由 server.ts 传入共享的 store / registry / runtime。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { saveConfig } from '../config.js';
import { decideApproval } from '../approval.js';
import { onApprovalDecided, startRun } from '../workflow.js';
import { publishTask, requestDeployApproval } from '../publish.js';
import type { Registry } from '../registry.js';
import type { Runtime } from '../runtime.js';
import type { Store } from '../store.js';

export interface ConsoleDeps {
  store: Store;
  registry: Registry;
  runtime: Runtime;
  token: string;
  log: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
}

const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function authorized(req: IncomingMessage, url: URL, token: string): boolean {
  if (!token) return true;
  const header = req.headers['x-console-token'];
  if (typeof header === 'string' && header === token) return true;
  return url.searchParams.get('token') === token;
}

export function startConsole(deps: ConsoleDeps, port: number, host = '0.0.0.0') {
  const { store, registry, runtime, token, log } = deps;

  /** 改配置 → 落盘 → 热重载 */
  const persist = () => {
    const config = registry.config;
    saveConfig(config);
    registry.reload(config);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;

    try {
      // 静态页面不需要 token（页面内部再带 token 调 API）
      if (path === '/' || path === '/index.html') {
        const html = await readFile(join(PUBLIC_DIR, 'index.html'), 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (!path.startsWith('/api/')) {
        json(res, 404, { error: 'not found' });
        return;
      }
      if (!authorized(req, url, token)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }

      const parts = path.split('/').filter(Boolean); // ['api', ...]

      // ---- 只读总览 ----
      if (req.method === 'GET' && path === '/api/state') {
        const config = registry.config;
        json(res, 200, {
          agents: config.agents,
          models: config.models,
          bindings: config.bindings,
          workflows: config.workflows,
          tasks: await store.listTasks(30),
          approvals: await store.listApprovals(),
          notes: await store.findNotes({ limit: 50 }),
        });
        return;
      }

      // ---- Agent 编辑 ----
      if (req.method === 'POST' && parts[1] === 'agents' && parts[2]) {
        const body = await readBody(req);
        const agent = registry.config.agents.find((a) => a.id === parts[2]);
        if (!agent) {
          json(res, 404, { error: 'agent not found' });
          return;
        }
        if (typeof body.persona === 'string') agent.persona = body.persona;
        if (body.models && typeof body.models === 'object') {
          const m = body.models as { default?: string; allow?: string[] };
          if (m.default) agent.models.default = m.default;
          if (Array.isArray(m.allow)) agent.models.allow = m.allow;
        }
        if (body.policy && typeof body.policy === 'object') {
          Object.assign(agent.policy, body.policy as Record<string, unknown>);
        }
        persist();
        log('info', '配置更新', { entity: 'agent', id: agent.id });
        json(res, 200, { ok: true, agent });
        return;
      }

      // ---- 绑定编辑 ----
      if (req.method === 'POST' && parts[1] === 'bindings' && parts[2]) {
        const body = await readBody(req);
        const binding = registry.config.bindings.find((b) => b.id === parts[2]);
        if (!binding) {
          json(res, 404, { error: 'binding not found' });
          return;
        }
        if (typeof body.agentId === 'string') binding.agentId = body.agentId;
        if (typeof body.mode === 'string') binding.mode = body.mode as never;
        if (Array.isArray(body.routes)) binding.routes = body.routes as never;
        if (typeof body.priority === 'number') binding.priority = body.priority;
        persist();
        log('info', '配置更新', { entity: 'binding', id: binding.id });
        json(res, 200, { ok: true, binding });
        return;
      }

      // ---- 审批 ----
      if (req.method === 'POST' && parts[1] === 'approvals' && parts[2] && parts[3] === 'decide') {
        const body = await readBody(req);
        const id = Number(parts[2]);
        const approve = body.approve === true;
        const result = await decideApproval({ store, log }, { approvalId: id, approve, by: 'console' });
        if (!result.ok) {
          json(res, 400, { error: result.reason });
          return;
        }
        await onApprovalDecided({ store, runtime, registry, log }, id, approve).catch(() => {});
        json(res, 200, { ok: true, approval: result.approval });
        return;
      }

      // ---- 任务重跑 ----
      if (req.method === 'POST' && parts[1] === 'tasks' && parts[2] && parts[3] === 'rerun') {
        const task = await store.getTask(Number(parts[2]));
        if (!task) {
          json(res, 404, { error: 'task not found' });
          return;
        }
        const outcome = await runtime.run({
          agentId: task.agent_id,
          prompt: task.input,
          channel: 'console',
          channelKey: '',
        });
        json(res, 200, { ok: outcome.status !== 'failed', status: outcome.status, text: outcome.text });
        return;
      }

      // ---- 发布 ----
      if (req.method === 'POST' && parts[1] === 'tasks' && parts[2] && parts[3] === 'publish') {
        const task = await store.getTask(Number(parts[2]));
        if (!task) {
          json(res, 404, { error: 'task not found' });
          return;
        }
        const agent = registry.agent(task.agent_id);
        if (!agent) {
          json(res, 404, { error: 'agent not found' });
          return;
        }
        const deps = { store, registry, runtime, log };
        const approval = await requestDeployApproval(deps, task, agent);
        if (approval) {
          json(res, 200, { ok: false, needsApproval: true, approvalId: approval.id, message: `需要审批 #${approval.id}` });
          return;
        }
        const result = await publishTask(deps, task);
        json(res, 200, result);
        return;
      }

      // ---- 记忆 ----
      if (req.method === 'POST' && path === '/api/notes') {
        const body = await readBody(req);
        const owner = String(body.owner ?? '');
        const file = String(body.path ?? '');
        if (!owner || !file) {
          json(res, 400, { error: 'owner 和 path 必填' });
          return;
        }
        await store.saveNote({
          owner,
          path: file,
          content: String(body.content ?? ''),
          tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
        });
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'DELETE' && parts[1] === 'notes' && parts[2]) {
        await store.deleteNote(Number(parts[2]));
        json(res, 200, { ok: true });
        return;
      }

      // ---- 工作流编辑 ----
      if (req.method === 'POST' && path === '/api/workflows') {
        const body = await readBody(req);
        const def = body.workflow as { id?: string } | undefined;
        if (!def?.id) {
          json(res, 400, { error: 'workflow.id 必填' });
          return;
        }
        const list = registry.config.workflows;
        const index = list.findIndex((w) => w.id === def.id);
        if (index >= 0) list[index] = def as never;
        else list.push(def as never);
        persist();
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'DELETE' && parts[1] === 'workflows' && parts[2]) {
        const list = registry.config.workflows;
        const index = list.findIndex((w) => w.id === parts[2]);
        if (index >= 0) list.splice(index, 1);
        persist();
        json(res, 200, { ok: true });
        return;
      }

      // ---- 运行工作流 ----
      if (req.method === 'POST' && parts[1] === 'workflows' && parts[2] && parts[3] === 'run') {
        const body = await readBody(req);
        const result = await startRun(
          { store, runtime, registry, log },
          parts[2],
          String(body.input ?? ''),
          'console',
          '',
        );
        json(res, 200, { ok: true, ...result });
        return;
      }

      json(res, 404, { error: 'not found' });
    } catch (err) {
      log('error', '管理接口异常', { error: String(err) });
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.listen(port, host, () => log('info', '管理界面就绪', { port, host }));
  return { stop: () => server.close() };
}
