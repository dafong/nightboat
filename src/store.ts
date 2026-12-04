/**
 * 存储：SQLite（@libsql/client）。M0 只落任务、记忆、审计三张表，
 * 其余表（agents/bindings/models）暂由 YAML 配置承载，后续做管理面再入库。
 */
import { createClient, type Client } from '@libsql/client';

const SCHEMA = `
create table if not exists tasks (
  id integer primary key autoincrement,
  agent_id text not null,
  channel text not null default 'cli',
  channel_key text not null default '',
  source_key text,
  input text not null,
  status text not null default 'queued',
  workspace text,
  session_id text,
  model_used text,
  card_message_id text,
  sender text,
  self_token text,
  summary text,
  diff text,
  error text,
  interrupted integer default 0,
  created_at integer not null default (unixepoch()),
  updated_at integer not null default (unixepoch())
);
create unique index if not exists tasks_source_idx on tasks(channel, channel_key, source_key);

create table if not exists memory_notes (
  id integer primary key autoincrement,
  owner_agent text not null,
  project text not null default '',
  path text not null,
  content text not null,
  tags text not null default '',
  updated_at integer not null default (unixepoch()),
  unique(owner_agent, project, path)
);

create table if not exists grants (
  id integer primary key autoincrement,
  agent_id text not null,
  capability text not null,
  scope text not null default '*',
  granted_by text,
  expires_at integer,
  created_at integer not null default (unixepoch())
);
create index if not exists grants_lookup on grants(agent_id, capability, scope);

create table if not exists approvals (
  id integer primary key autoincrement,
  task_id integer,
  agent_id text not null,
  capability text not null,
  scope text not null default '*',
  subject text not null,
  status text not null default 'pending',
  approvers text,
  channel text,
  channel_key text,
  card_message_id text,
  payload text,
  decided_by text,
  decided_at integer,
  expires_at integer,
  created_at integer not null default (unixepoch())
);
create index if not exists approvals_status on approvals(status, id);

create table if not exists workflow_runs (
  id integer primary key autoincrement,
  def_id text not null,
  status text not null default 'running',
  current_step text,
  context text not null default '{}',
  created_at integer not null default (unixepoch()),
  updated_at integer not null default (unixepoch())
);

create table if not exists workflow_steps (
  id integer primary key autoincrement,
  run_id integer not null,
  step_id text not null,
  type text not null,
  status text not null default 'pending',
  output text,
  approval_id integer,
  started_at integer,
  ended_at integer
);
create index if not exists workflow_steps_run on workflow_steps(run_id, id);

create table if not exists messages (
  id integer primary key autoincrement,
  from_agent text not null,
  to_agent text not null,
  kind text not null default 'ask',
  correlation_id text not null,
  depth integer not null default 0,
  payload text,
  status text not null default 'pending',
  reply text,
  created_at integer not null default (unixepoch()),
  updated_at integer not null default (unixepoch())
);

create table if not exists audit_log (
  id integer primary key autoincrement,
  actor_type text not null,
  actor_id text not null,
  action text not null,
  entity text,
  entity_id text,
  detail text,
  at integer not null default (unixepoch())
);
`;

export interface ApprovalRow {
  id: number;
  task_id: number | null;
  agent_id: string;
  capability: string;
  scope: string;
  subject: string;
  status: string;
  approvers: string | null;
  channel: string | null;
  channel_key: string | null;
  card_message_id: string | null;
  payload: string | null;
  decided_by: string | null;
  expires_at: number | null;
}

export interface GrantRow {
  id: number;
  agent_id: string;
  capability: string;
  scope: string;
  expires_at: number | null;
}

export interface TaskRow {
  id: number;
  agent_id: string;
  channel: string;
  channel_key: string;
  source_key: string | null;
  input: string;
  status: string;
  workspace: string | null;
  session_id: string | null;
  model_used: string | null;
  card_message_id: string | null;
  sender: string | null;
  self_token: string | null;
  summary: string | null;
  diff: string | null;
  error: string | null;
  interrupted: number | null;
}

export interface Store {
  readonly db: Client;
  init(): Promise<void>;
  createTask(input: {
    agentId: string;
    channel: string;
    channelKey: string;
    sourceKey?: string | null;
    input: string;
    workspace?: string | null;
    model?: string | null;
    sender?: string | null;
    selfToken?: string | null;
  }): Promise<TaskRow>;
  updateTask(id: number, patch: Partial<Pick<TaskRow, 'status' | 'summary' | 'diff' | 'error' | 'session_id' | 'model_used' | 'interrupted' | 'workspace' | 'card_message_id' | 'sender' | 'self_token'>>): Promise<void>;
  getTask(id: number): Promise<TaskRow | null>;
  /** 按自改 token 找任务（Agent 调 /api/self 时用） */
  findTaskBySelfToken(token: string): Promise<TaskRow | null>;
  /** 某渠道里该 Agent 最近一个待确认的任务 */
  latestAwaitingTask(agentId: string, channelKey: string): Promise<TaskRow | null>;
  findBySource(channel: string, channelKey: string, sourceKey: string): Promise<TaskRow | null>;
  /** 重启后把 running 放回队列 */
  requeueInterrupted(): Promise<number>;
  audit(entry: { actorType: string; actorId: string; action: string; entity?: string; entityId?: string; detail?: unknown }): Promise<void>;
  createRun(input: { defId: string; context: string }): Promise<{ id: number }>;
  getRun(id: number): Promise<{ id: number; def_id: string; status: string; current_step: string | null; context: string } | null>;
  updateRun(id: number, patch: { status?: string; current_step?: string | null; context?: string }): Promise<void>;
  addStep(input: { runId: number; stepId: string; type: string; status: string; approvalId?: number | null }): Promise<void>;
  updateStep(runId: number, stepId: string, patch: { status?: string; output?: string; approvalId?: number | null }): Promise<void>;
  getStep(runId: number, stepId: string): Promise<{ step_id: string; status: string; output: string | null; approval_id: number | null } | null>;
  listSteps(runId: number): Promise<Array<{ step_id: string; status: string; output: string | null; type: string }>>;
  findStepByApproval(approvalId: number): Promise<{ run_id: number; step_id: string } | null>;
  listExpiredApprovals(): Promise<ApprovalRow[]>;
  createApproval(input: {
    taskId: number | null;
    agentId: string;
    capability: string;
    scope: string;
    subject: string;
    approvers: string | null;
    channel: string | null;
    channelKey: string | null;
    ttlHours: number;
    /** 自改类审批携带的改动 JSON */
    payload?: string | null;
  }): Promise<ApprovalRow>;
  getApproval(id: number): Promise<ApprovalRow | null>;
  setApprovalCard(id: number, cardMessageId: string): Promise<void>;
  decideApproval(id: number, status: 'approved' | 'denied', by: string): Promise<void>;
  listApprovals(status?: string): Promise<ApprovalRow[]>;
  addGrant(input: { agentId: string; capability: string; scope: string; grantedBy: string; expiresAt: number | null }): Promise<void>;
  activeGrant(agentId: string, capability: string, scope: string): Promise<GrantRow | null>;
  createMessage(input: { from: string; to: string; kind: string; correlationId: string; depth: number; payload: unknown }): Promise<void>;
  finishMessage(correlationId: string, status: string, reply: string): Promise<void>;
  saveNote(input: { owner: string; project?: string; path: string; content: string; tags?: string[] }): Promise<void>;
  findNotes(input: { query?: string; tags?: string[]; owner?: string; limit?: number }): Promise<Array<{ id: number; owner: string; path: string; content: string; tags: string }>>;
  listTasks(limit: number): Promise<TaskRow[]>;
  deleteNote(id: number): Promise<void>;
  /** 删除 Agent 名下全部数据（任务、记忆、审批、消息） */
  purgeAgent(agentId: string): Promise<void>;
  countAgentData(agentId: string): Promise<{ tasks: number; notes: number; approvals: number }>;
  close(): Promise<void>;
}

export function openStore(file: string): Store {
  const db = createClient({ url: `file:${file}` });

  const store: Store = {
    db,
    async init() {
      await db.executeMultiple(SCHEMA);
      // 老库补列
      const cols = await db.execute("select name from pragma_table_info('tasks')");
      const names = new Set(cols.rows.map((r) => String(r.name)));
      if (!names.has('card_message_id')) {
        await db.execute('alter table tasks add column card_message_id text');
      }
      if (!names.has('sender')) await db.execute('alter table tasks add column sender text');
      if (!names.has('self_token')) await db.execute('alter table tasks add column self_token text');
      const approvalCols = await db.execute("select name from pragma_table_info('approvals')");
      const approvalNames = new Set(approvalCols.rows.map((r) => String(r.name)));
      if (!approvalNames.has('payload')) await db.execute('alter table approvals add column payload text');
    },
    async createTask(input) {
      const res = await db.execute({
        sql: `insert into tasks (agent_id, channel, channel_key, source_key, input, workspace, model_used, sender, self_token)
              values (?, ?, ?, ?, ?, ?, ?, ?, ?) returning *`,
        args: [input.agentId, input.channel, input.channelKey, input.sourceKey ?? null, input.input, input.workspace ?? null, input.model ?? null, input.sender ?? null, input.selfToken ?? null],
      });
      return res.rows[0] as unknown as TaskRow;
    },
    async updateTask(id, patch) {
      const sets: string[] = [];
      const args: Array<string | number | null> = [];
      for (const [key, value] of Object.entries(patch)) {
        sets.push(`${key} = ?`);
        args.push((value as string | number | null) ?? null);
      }
      if (sets.length === 0) return;
      sets.push('updated_at = unixepoch()');
      args.push(id);
      await db.execute({ sql: `update tasks set ${sets.join(', ')} where id = ?`, args });
    },
    async findTaskBySelfToken(token) {
      const res = await db.execute({ sql: 'select * from tasks where self_token = ? limit 1', args: [token] });
      return (res.rows[0] as unknown as TaskRow) ?? null;
    },

    async latestAwaitingTask(agentId, channelKey) {
      const result = await db.execute({
        sql: "select * from tasks where agent_id = ? and channel_key = ? and status = 'awaiting_approval' order by id desc limit 1",
        args: [agentId, channelKey],
      });
      const row = result.rows[0];
      return (row as unknown as TaskRow) ?? null;
    },

    async getTask(id) {
      const res = await db.execute({ sql: 'select * from tasks where id = ?', args: [id] });
      return (res.rows[0] as unknown as TaskRow) ?? null;
    },
    async findBySource(channel, channelKey, sourceKey) {
      const res = await db.execute({
        sql: 'select * from tasks where channel = ? and channel_key = ? and source_key = ? limit 1',
        args: [channel, channelKey, sourceKey],
      });
      return (res.rows[0] as unknown as TaskRow) ?? null;
    },
    async requeueInterrupted() {
      const res = await db.execute(
        "update tasks set status = 'queued', interrupted = 1, updated_at = unixepoch() where status = 'running' returning id",
      );
      return res.rows.length;
    },
    async audit(entry) {
      await db.execute({
        sql: 'insert into audit_log (actor_type, actor_id, action, entity, entity_id, detail) values (?, ?, ?, ?, ?, ?)',
        args: [
          entry.actorType,
          entry.actorId,
          entry.action,
          entry.entity ?? null,
          entry.entityId ?? null,
          entry.detail === undefined ? null : JSON.stringify(entry.detail),
        ],
      });
    },
    async createRun(input) {
      const res = await db.execute({
        sql: 'insert into workflow_runs (def_id, context) values (?, ?) returning id',
        args: [input.defId, input.context],
      });
      return { id: Number(res.rows[0]!.id) };
    },
    async getRun(id) {
      const res = await db.execute({ sql: 'select * from workflow_runs where id = ?', args: [id] });
      return (res.rows[0] as never) ?? null;
    },
    async updateRun(id, patch) {
      const sets: string[] = [];
      const args: Array<string | number | null> = [];
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        sets.push(`${key} = ?`);
        args.push(value as string | number | null);
      }
      if (sets.length === 0) return;
      sets.push('updated_at = unixepoch()');
      args.push(id);
      await db.execute({ sql: `update workflow_runs set ${sets.join(', ')} where id = ?`, args });
    },
    async addStep(input) {
      await db.execute({
        sql: 'insert into workflow_steps (run_id, step_id, type, status, approval_id, started_at) values (?, ?, ?, ?, ?, unixepoch())',
        args: [input.runId, input.stepId, input.type, input.status, input.approvalId ?? null],
      });
    },
    async updateStep(runId, stepId, patch) {
      const sets: string[] = [];
      const args: Array<string | number | null> = [];
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        sets.push(`${key} = ?`);
        args.push(value as string | number | null);
      }
      if (sets.length === 0) return;
      sets.push('ended_at = unixepoch()');
      args.push(runId, stepId);
      await db.execute({ sql: `update workflow_steps set ${sets.join(', ')} where run_id = ? and step_id = ?`, args });
    },
    async getStep(runId, stepId) {
      const res = await db.execute({
        sql: 'select step_id, status, output, approval_id from workflow_steps where run_id = ? and step_id = ? limit 1',
        args: [runId, stepId],
      });
      return (res.rows[0] as never) ?? null;
    },
    async listSteps(runId) {
      const res = await db.execute({
        sql: 'select step_id, status, output, type from workflow_steps where run_id = ? order by id',
        args: [runId],
      });
      return res.rows as never;
    },
    async createApproval(input) {
      const res = await db.execute({
        sql: `insert into approvals (task_id, agent_id, capability, scope, subject, approvers, channel, channel_key, payload, expires_at)
              values (?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch() + ?) returning *`,
        args: [
          input.taskId,
          input.agentId,
          input.capability,
          input.scope,
          input.subject,
          input.approvers,
          input.channel,
          input.channelKey,
          input.payload ?? null,
          input.ttlHours * 3600,
        ],
      });
      return res.rows[0] as unknown as ApprovalRow;
    },
    async getApproval(id) {
      const res = await db.execute({ sql: 'select * from approvals where id = ?', args: [id] });
      return (res.rows[0] as unknown as ApprovalRow) ?? null;
    },
    async setApprovalCard(id, cardMessageId) {
      await db.execute({ sql: 'update approvals set card_message_id = ? where id = ?', args: [cardMessageId, id] });
    },
    async decideApproval(id, status, by) {
      await db.execute({
        sql: 'update approvals set status = ?, decided_by = ?, decided_at = unixepoch() where id = ?',
        args: [status, by, id],
      });
    },
    async listApprovals(status) {
      const res = status
        ? await db.execute({ sql: 'select * from approvals where status = ? order by id desc limit 50', args: [status] })
        : await db.execute('select * from approvals order by id desc limit 50');
      return res.rows as unknown as ApprovalRow[];
    },
    async addGrant(input) {
      await db.execute({
        sql: 'insert into grants (agent_id, capability, scope, granted_by, expires_at) values (?, ?, ?, ?, ?)',
        args: [input.agentId, input.capability, input.scope, input.grantedBy, input.expiresAt],
      });
    },
    async activeGrant(agentId, capability, scope) {
      const res = await db.execute({
        sql: `select * from grants where agent_id = ? and capability = ? and scope = ? and (expires_at is null or expires_at > unixepoch()) order by id desc limit 1`,
        args: [agentId, capability, scope],
      });
      return (res.rows[0] as unknown as GrantRow) ?? null;
    },
    async findStepByApproval(approvalId) {
      const res = await db.execute({
        sql: 'select run_id, step_id from workflow_steps where approval_id = ? limit 1',
        args: [approvalId],
      });
      return (res.rows[0] as never) ?? null;
    },
    async listExpiredApprovals() {
      const res = await db.execute(
        "select * from approvals where status = 'pending' and expires_at is not null and expires_at < unixepoch()",
      );
      return res.rows as unknown as ApprovalRow[];
    },
    async createMessage(input) {
      await db.execute({
        sql: 'insert into messages (from_agent, to_agent, kind, correlation_id, depth, payload) values (?, ?, ?, ?, ?, ?)',
        args: [input.from, input.to, input.kind, input.correlationId, input.depth, JSON.stringify(input.payload)],
      });
    },
    async finishMessage(correlationId, status, reply) {
      await db.execute({
        sql: 'update messages set status = ?, reply = ?, updated_at = unixepoch() where correlation_id = ?',
        args: [status, reply.slice(0, 4000), correlationId],
      });
    },
    async saveNote(input) {
      await db.execute({
        sql: `insert into memory_notes (owner_agent, project, path, content, tags) values (?, ?, ?, ?, ?)
              on conflict(owner_agent, project, path) do update set content = excluded.content, tags = excluded.tags, updated_at = unixepoch()`,
        args: [input.owner, input.project ?? '', input.path, input.content, (input.tags ?? []).join(',')],
      });
    },
    async listTasks(limit) {
      const res = await db.execute({ sql: 'select * from tasks order by id desc limit ?', args: [limit] });
      return res.rows as unknown as TaskRow[];
    },
    async purgeAgent(agentId) {
      await db.execute({ sql: 'delete from tasks where agent_id = ?', args: [agentId] });
      await db.execute({ sql: 'delete from memory_notes where owner_agent = ?', args: [agentId] });
      await db.execute({ sql: 'delete from approvals where agent_id = ?', args: [agentId] });
      await db.execute({ sql: 'delete from grants where agent_id = ?', args: [agentId] });
      await db.execute({ sql: 'delete from messages where from_agent = ? or to_agent = ?', args: [agentId, agentId] });
    },
    async countAgentData(agentId) {
      const one = async (sql: string) => Number((await db.execute({ sql, args: [agentId] })).rows[0]?.n ?? 0);
      return {
        tasks: await one('select count(*) as n from tasks where agent_id = ?'),
        notes: await one('select count(*) as n from memory_notes where owner_agent = ?'),
        approvals: await one('select count(*) as n from approvals where agent_id = ?'),
      };
    },
    async deleteNote(id) {
      await db.execute({ sql: 'delete from memory_notes where id = ?', args: [id] });
    },
    async findNotes(input) {
      const clauses: string[] = [];
      const args: string[] = [];
      if (input.owner) {
        clauses.push('owner_agent = ?');
        args.push(input.owner);
      }
      if (input.query) {
        clauses.push('(path like ? or content like ?)');
        args.push(`%${input.query}%`, `%${input.query}%`);
      }
      for (const tag of input.tags ?? []) {
        clauses.push('tags like ?');
        args.push(`%${tag}%`);
      }
      const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
      const res = await db.execute({
        sql: `select id, owner_agent as owner, path, content, tags from memory_notes ${where} order by updated_at desc limit ?`,
        args: [...args, input.limit ?? 20],
      });
      return res.rows as unknown as Array<{ id: number; owner: string; path: string; content: string; tags: string }>;
    },
    async close() {
      db.close();
    },
  };

  return store;
}
