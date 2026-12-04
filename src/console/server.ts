/**
 * 管理界面：单个 HTTP 服务，提供 JSON API 与静态页面。
 * 启动时由 server.ts 传入共享的 store / registry / runtime。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { loadConfig, saveConfig } from '../config.js';
import { decideApproval } from '../approval.js';
import { onApprovalDecided, startRun } from '../workflow.js';
import { publishTask, requestDeployApproval } from '../publish.js';
import { syncDshProfile } from '../dsh-profile.js';
import { CAPABILITY_SPECS } from '../capabilities.js';
import { applySelfChange, requestSelfChange } from '../self.js';
import type { Registry } from '../registry.js';
import type { Runtime } from '../runtime.js';
import type { Store } from '../store.js';

export interface ConsoleDeps {
  store: Store;
  registry: Registry;
  runtime: Runtime;
  token: string;
  /** 任务状态变化后刷新它在飞书里的卡片 */
  onTaskChanged?: (taskId: number) => Promise<void>;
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

/** 调用接入点的 /models 拿模型清单 */
async function discoverModels(provider: {
  api: string;
  baseURL: string;
  apiKeyEnv: string;
}): Promise<{ ok: boolean; ids?: string[]; error?: string }> {
  const key = process.env[provider.apiKeyEnv];
  if (!key) return { ok: false, error: `环境变量 ${provider.apiKeyEnv} 未设置` };
  const url = `${provider.baseURL.replace(/\/$/, '')}/models`;
  const headers: Record<string, string> = provider.api === 'anthropic-messages'
    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { authorization: `Bearer ${key}` };
  try {
    const resp = await fetch(url, { headers });
    const body = (await resp.json()) as { data?: Array<{ id?: string }>; error?: { message?: string } };
    if (!resp.ok) return { ok: false, error: body.error?.message ?? `HTTP ${resp.status}` };
    const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id));
    return { ok: true, ids };
  } catch (err) {
    return { ok: false, error: `拉取失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

/** 把拉到的模型补进 models.yaml（已存在的不动），返回新增数量 */
function importModels(
  config: { models: Array<{ id: string; provider: string; model: string; displayName?: string; tiers?: string[]; vision?: boolean }> },
  providerId: string,
  ids: string[],
): number {
  const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  let added = 0;
  for (const literal of ids) {
    if (config.models.some((m) => m.provider === providerId && m.model === literal)) continue;
    let id = slug(literal) || 'model';
    if (config.models.some((m) => m.id === id)) id = `${id}-${providerId}`;
    config.models.push({
      id,
      displayName: literal.split('/').pop() ?? literal,
      provider: providerId,
      model: literal,
      tiers: [],
      vision: false,
    });
    added += 1;
  }
  return added;
}

export function startConsole(deps: ConsoleDeps, port: number, host = '0.0.0.0') {
  const { store, registry, runtime, token, log, onTaskChanged } = deps;

  /** 改配置 → 落盘 → 从盘重载（保证内存/文件一致） */
  const persist = () => {
    saveConfig(registry.config);
    registry.reload(loadConfig(registry.config.dir));
    syncDshProfile(registry.config, process.env.DSH_HOME_DIR);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;

    try {
      // 静态页面不需要 token（页面内部再带 token 调 API）
      if (path === '/' || path === '/index.html') {
        const html = await readFile(join(PUBLIC_DIR, 'index.html'), 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        return;
      }

      if (!path.startsWith('/api/')) {
        json(res, 404, { error: 'not found' });
        return;
      }
      // /api/self 用任务级 token 鉴权，不走控制台 token
      if (!path.startsWith('/api/self') && !authorized(req, url, token)) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }

      const parts = path.split('/').filter(Boolean); // ['api', ...]

      // ---- Agent 自我配置（任务级 token）----
      if (path.startsWith('/api/self')) {
        const token = String(req.headers['x-self-token'] ?? '');
        const task = token ? await store.findTaskBySelfToken(token) : null;
        if (!task) {
          json(res, 401, { error: '无效的自改凭证' });
          return;
        }
        const agent = registry.agent(task.agent_id);
        if (!agent) {
          json(res, 404, { error: 'Agent 不存在' });
          return;
        }
        const selfDeps = { store, registry, log };

        if (req.method === 'GET' && path === '/api/self') {
          const identity = registry.config.identities.find((i) => i.id === agent.identityId);
          json(res, 200, {
            agent: { id: agent.id, name: agent.name, description: agent.description },
            identity: identity ? { id: identity.id, name: identity.name, persona: identity.persona, answer: identity.answer } : null,
            capabilities: Object.keys(agent.capabilities),
            commands: agent.commands.map((c) => ({ id: c.id, triggers: c.triggers, description: c.description })),
            owners: agent.owners,
          });
          return;
        }

        if ((req.method === 'PATCH' || req.method === 'POST') && path === '/api/self/answer') {
          const body = await readBody(req);
          const result = await requestSelfChange(selfDeps, agent, task, 'answer', body as Record<string, unknown>);
          json(res, 200, {
            applied: result.applied,
            pending: !result.applied,
            approvalId: result.approvalId,
            message: result.applied ? `已生效：${result.description}` : `已发起审批 #${result.approvalId}`,
          });
          return;
        }

        if (req.method === 'POST' && path === '/api/self/persona') {
          const body = await readBody(req);
          const result = await requestSelfChange(selfDeps, agent, task, 'persona', { text: body.text });
          json(res, 200, {
            applied: result.applied,
            pending: !result.applied,
            approvalId: result.approvalId,
            message: result.applied ? '已追加提示词' : `已发起审批 #${result.approvalId}`,
          });
          return;
        }

        if (req.method === 'POST' && path === '/api/self/notes') {
          const body = await readBody(req);
          const notePath = String(body.path ?? '').trim();
          const content = String(body.content ?? '').trim();
          if (!notePath || !content) {
            json(res, 400, { error: 'path 与 content 必填' });
            return;
          }
          await store.saveNote({
            owner: agent.id,
            project: String(body.project ?? ''),
            path: notePath,
            content,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          });
          await store.audit({ actorType: 'agent', actorId: agent.id, action: 'self.note', entity: 'note', entityId: notePath, detail: content.slice(0, 300) });
          json(res, 200, { applied: true, message: '已记下' });
          return;
        }

        json(res, 404, { error: '未知的自改接口' });
        return;
      }

      // ---- 只读总览 ----
      if (req.method === 'GET' && path === '/api/state') {
        const config = registry.config;
        const usage = (cap: string) => config.identities.filter((i) => i.capabilities[cap as never]).length;
        json(res, 200, {
          agents: config.agents,
          agentConfigs: config.agentConfigs,
          identities: config.identities,
          executions: config.executions,
          models: config.models,
          providers: config.providers,
          bindings: config.bindings,
          workflows: config.workflows,
          capabilities: Object.entries(CAPABILITY_SPECS).map(([id, spec]) => ({ id, ...spec, usedBy: usage(id) })),
          commands: config.commands,
          builtinHandlers: ['help', 'publish', 'approve', 'reject'],
          tasks: await store.listTasks(30),
          approvals: await store.listApprovals(),
          notes: await store.findNotes({ limit: 50 }),
        });
        return;
      }

      // ---- 新建 Agent ----
      if (req.method === 'POST' && path === '/api/agents') {
        const body = await readBody(req);
        const id = String(body.id ?? '').trim();
        const name = String(body.name ?? '').trim();
        const identity = String(body.identity ?? '').trim();
        const execution = String(body.execution ?? '').trim();
        if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(id)) {
          json(res, 400, { error: 'id 只能用小写字母、数字和连字符（2–41 位）' });
          return;
        }
        const config = registry.config;
        if (config.agents.some((a) => a.id === id)) {
          json(res, 409, { error: `Agent ${id} 已存在` });
          return;
        }
        if (!config.identities.some((i) => i.id === identity)) {
          json(res, 400, { error: `身份 ${identity} 不存在` });
          return;
        }
        if (!config.executions.some((e) => e.id === execution)) {
          json(res, 400, { error: `执行模式 ${execution} 不存在` });
          return;
        }
        config.agentConfigs.push({
          id,
          name,
          description: String(body.description ?? ''),
          identity,
          execution,
          owners: Array.isArray(body.owners) ? body.owners.map(String) : [],
          commands: Array.isArray(body.commands) ? body.commands.map(String) : [],
          privateCommands: [],
        });
        persist();
        json(res, 200, { ok: true, id });
        return;
      }

      // ---- 删除 Agent（级联）----
      if (req.method === 'DELETE' && parts[1] === 'agents' && parts[2]) {
        const id = parts[2];
        const config = registry.config;
        const index = config.agentConfigs.findIndex((a) => a.id === id);
        if (index < 0) {
          json(res, 404, { error: 'agent not found' });
          return;
        }
        config.agentConfigs.splice(index, 1);
        config.bindings = config.bindings.filter((b) => b.agentId !== id);
        persist();
        await store.purgeAgent(id);
        log('warn', 'Agent 已删除并清理数据', { agent: id });
        json(res, 200, { ok: true });
        return;
      }

      // ---- 身份 ----
      if (req.method === 'POST' && path === '/api/identities') {
        const body = await readBody(req);
        const def = body.identity as { id?: string } | undefined;
        if (!def?.id) {
          json(res, 400, { error: 'identity.id 必填' });
          return;
        }
        const list = registry.config.identities;
        const index = list.findIndex((i) => i.id === def.id);
        if (index >= 0) list[index] = def as never;
        else list.push(def as never);
        persist();
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'DELETE' && parts[1] === 'identities' && parts[2]) {
        const config = registry.config;
        const used = config.agents.filter((a) => a.identityId === parts[2]);
        if (used.length > 0) {
          json(res, 409, { error: `被 ${used.map((a) => a.id).join('、')} 引用，不能删除` });
          return;
        }
        config.identities = config.identities.filter((i) => i.id !== parts[2]);
        persist();
        json(res, 200, { ok: true });
        return;
      }

      // ---- 执行模式 ----
      if (req.method === 'POST' && path === '/api/executions') {
        const body = await readBody(req);
        const def = body.execution as { id?: string } | undefined;
        if (!def?.id) {
          json(res, 400, { error: 'execution.id 必填' });
          return;
        }
        const list = registry.config.executions;
        const index = list.findIndex((e) => e.id === def.id);
        if (index >= 0) list[index] = def as never;
        else list.push(def as never);
        persist();
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'DELETE' && parts[1] === 'executions' && parts[2]) {
        const config = registry.config;
        const used = config.agents.filter((a) => a.executionId === parts[2]);
        if (used.length > 0) {
          json(res, 409, { error: `被 ${used.map((a) => a.id).join('、')} 引用，不能删除` });
          return;
        }
        config.executions = config.executions.filter((e) => e.id !== parts[2]);
        persist();
        json(res, 200, { ok: true });
        return;
      }

      // ---- 接入点 ----
      if (req.method === 'POST' && path === '/api/providers') {
        const body = await readBody(req);
        const def = body.provider as { id?: string; apiKeyEnv?: string } | undefined;
        if (!def?.id || !def.apiKeyEnv) {
          json(res, 400, { error: 'provider 需要 id 和 apiKeyEnv' });
          return;
        }
        const config = registry.config;
        const index = config.providers.findIndex((p) => p.id === def.id);
        if (index >= 0) config.providers[index] = def as never;
        else config.providers.push(def as never);

        // 保存接入点后立即拉一次模型并入库
        const found = await discoverModels(def as { api: string; baseURL: string; apiKeyEnv: string });
        const added = found.ok ? importModels(config, String(def.id), found.ids ?? []) : 0;
        persist();
        json(res, 200, { ok: true, added, error: found.ok ? undefined : found.error });
        return;
      }

      if (req.method === 'DELETE' && parts[1] === 'providers' && parts[2]) {
        const config = registry.config;
        const own = config.models.filter((m) => m.provider === parts[2]);
        const ownIds = new Set(own.map((m) => m.id));
        const used = config.executions.filter((e) => e.models.allow.some((id) => ownIds.has(id)));
        if (used.length > 0) {
          json(res, 409, { error: `它的模型被 ${used.map((e) => e.id).join('、')} 使用，先改执行模式` });
          return;
        }
        config.providers = config.providers.filter((p) => p.id !== parts[2]);
        config.models = config.models.filter((m) => m.provider !== parts[2]);
        persist();
        json(res, 200, { ok: true, removedModels: own.length });
        return;
      }

      // 拉取接入点支持的模型列表
      if (req.method === 'POST' && parts[1] === 'providers' && parts[2] && parts[3] === 'discover') {
        const provider = registry.config.providers.find((p) => p.id === parts[2]);
        if (!provider) {
          json(res, 404, { error: '接入点不存在' });
          return;
        }
        const found = await discoverModels(provider);
        if (!found.ok) {
          json(res, 502, { error: found.error });
          return;
        }
        const added = importModels(registry.config, provider.id, found.ids ?? []);
        persist();
        json(res, 200, { ok: true, models: found.ids ?? [], added });
        return;
      }

      // ---- 模型 ----
      if (req.method === 'POST' && path === '/api/models') {
        const body = await readBody(req);
        const def = body.model as { id?: string; provider?: string; model?: string } | undefined;
        if (!def?.id || !def.provider || !def.model) {
          json(res, 400, { error: 'model 需要 id、provider、model' });
          return;
        }
        if (!registry.config.providers.some((p) => p.id === def.provider)) {
          json(res, 400, { error: `接入点 ${def.provider} 不存在` });
          return;
        }
        const list = registry.config.models;
        const index = list.findIndex((m) => m.id === def.id);
        if (index >= 0) list[index] = def as never;
        else list.push(def as never);
        persist();
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && parts[1] === 'models' && parts[2] && parts[3] === 'toggle') {
        const body = await readBody(req);
        const model = registry.config.models.find((m) => m.id === parts[2]);
        if (!model) {
          json(res, 404, { error: 'model not found' });
          return;
        }
        model.enabled = body.enabled !== false;
        persist();
        json(res, 200, { ok: true, enabled: model.enabled });
        return;
      }

      if (req.method === 'DELETE' && parts[1] === 'models' && parts[2]) {
        const config = registry.config;
        const used = config.executions.filter(
          (e) => e.models.default === parts[2] || e.models.allow.includes(parts[2] as string),
        );
        if (used.length > 0) {
          json(res, 409, { error: `被 ${used.map((e) => e.id).join('、')} 引用，不能删除` });
          return;
        }
        config.models = config.models.filter((m) => m.id !== parts[2]);
        persist();
        json(res, 200, { ok: true });
        return;
      }

      // ---- 渠道：新增 / 改归属 / 删除 ----
      if (req.method === 'POST' && path === '/api/bindings') {
        const body = await readBody(req);
        const channelKey = (body.channelKey ?? {}) as { appId?: string; chatId?: string; path?: string };
        const agentId = String(body.agentId ?? '');
        const id = String(body.id ?? '').trim();
        if (!id || !channelKey.appId || !channelKey.chatId) {
          json(res, 400, { error: '需要 id、appId、chatId 和 agentId' });
          return;
        }
        const config = registry.config;
        const taken = config.bindings.find(
          (b) => b.channelKey.appId === channelKey.appId && b.channelKey.chatId === channelKey.chatId,
        );
        if (taken) {
          json(res, 409, { error: `该渠道已被 ${taken.agentId} 占用` });
          return;
        }
        config.bindings.push({ id, channel: 'feishu', channelKey, agentId, priority: Number(body.priority ?? 100) });
        persist();
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'DELETE' && parts[1] === 'bindings' && parts[2]) {
        const config = registry.config;
        config.bindings = config.bindings.filter((b) => b.id !== parts[2]);
        persist();
        json(res, 200, { ok: true });
        return;
      }

      // ---- Agent 编辑（名称/简介/身份/执行模式）----
      if (req.method === 'POST' && parts[1] === 'agents' && parts[2]) {
        const body = await readBody(req);
        const config = registry.config;
        const ref = config.agentConfigs.find((a) => a.id === parts[2]);
        if (!ref) {
          json(res, 404, { error: 'agent not found' });
          return;
        }
        if (typeof body.name === 'string' && body.name.trim()) ref.name = body.name.trim();
        if (typeof body.description === 'string') ref.description = body.description;
        if (typeof body.identity === 'string') {
          if (!config.identities.some((i) => i.id === body.identity)) {
            json(res, 400, { error: `身份 ${body.identity} 不存在` });
            return;
          }
          ref.identity = body.identity;
        }
        if (typeof body.execution === 'string') {
          if (!config.executions.some((e) => e.id === body.execution)) {
            json(res, 400, { error: `执行模式 ${body.execution} 不存在` });
            return;
          }
          ref.execution = body.execution;
        }
        if (Array.isArray(body.commands)) ref.commands = body.commands.map(String);
        if (Array.isArray(body.privateCommands)) {
          ref.privateCommands = body.privateCommands.map((c: Record<string, unknown>) => ({
            id: String(c.id ?? ''),
            name: String(c.name ?? ''),
            description: String(c.description ?? ''),
            kind: c.kind === 'prompt' ? 'prompt' : 'builtin',
            handler: c.handler ? String(c.handler) : null,
            triggers: Array.isArray(c.triggers) ? c.triggers.map(String) : [],
            requires: c.requires ? String(c.requires) : null,
            approval: c.approval ? String(c.approval) : null,
            prompt: c.prompt ? String(c.prompt) : null,
          })) as never;
        }
        persist();
        json(res, 200, { ok: true, agent: registry.config.agents.find((a) => a.id === parts[2]) });
        return;
      }

      // ---- 指令 ----
      if (req.method === 'POST' && path === '/api/commands') {
        const body = await readBody(req);
        const triggers = Array.isArray(body.triggers)
          ? body.triggers.map((t: unknown) => String(t).trim()).filter(Boolean)
          : String(body.triggers ?? '').split(/[,，]/).map((t) => t.trim()).filter(Boolean);
        if (!body.id || triggers.length === 0) {
          json(res, 400, { error: 'id 与触发词必填' });
          return;
        }
        const command = {
          id: String(body.id),
          name: String(body.name ?? ''),
          description: String(body.description ?? ''),
          kind: body.kind === 'prompt' ? 'prompt' : 'builtin',
          handler: body.handler ? String(body.handler) : null,
          triggers,
          scope: body.scope === 'agent' ? 'agent' : 'shared',
          agent: body.scope === 'agent' ? String(body.agent ?? '') : null,
          requires: body.requires ? String(body.requires) : null,
          approval: body.approval ? String(body.approval) : null,
          prompt: body.prompt ? String(body.prompt) : null,
        };
        const index = registry.config.commands.findIndex((c) => c.id === command.id);
        if (index >= 0) registry.config.commands[index] = command as never;
        else registry.config.commands.push(command as never);
        persist();
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'DELETE' && parts[1] === 'commands' && parts[2]) {
        const index = registry.config.commands.findIndex((c) => c.id === parts[2]);
        if (index < 0) {
          json(res, 404, { error: 'command not found' });
          return;
        }
        registry.config.commands.splice(index, 1);
        persist();
        json(res, 200, { ok: true });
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

        const approval = result.approval;

        // 自改类审批：批准后应用到身份
        if (approve && approval?.capability === 'self' && approval.payload) {
          const agent = registry.agent(approval.agent_id);
          if (agent) {
            await applySelfChange({ store, registry, log }, agent, approval.scope as 'answer' | 'persona', JSON.parse(approval.payload));
          }
        }

        // 发布类审批：批准后在服务端直接发布
        if (approve && approval?.capability === 'deploy' && approval.task_id) {
          const task = await store.getTask(approval.task_id);
          if (task) {
            await publishTask(deps, task).catch(() => {});
            await deps.onTaskChanged?.(task.id).catch(() => {});
          }
        }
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
        await onTaskChanged?.(task.id).catch(() => {});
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
