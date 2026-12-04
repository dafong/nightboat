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
  }): Promise<TaskRow>;
  updateTask(id: number, patch: Partial<Pick<TaskRow, 'status' | 'summary' | 'diff' | 'error' | 'session_id' | 'model_used' | 'interrupted' | 'workspace'>>): Promise<void>;
  getTask(id: number): Promise<TaskRow | null>;
  findBySource(channel: string, channelKey: string, sourceKey: string): Promise<TaskRow | null>;
  /** 重启后把 running 放回队列 */
  requeueInterrupted(): Promise<number>;
  audit(entry: { actorType: string; actorId: string; action: string; entity?: string; entityId?: string; detail?: unknown }): Promise<void>;
  createMessage(input: { from: string; to: string; kind: string; correlationId: string; depth: number; payload: unknown }): Promise<void>;
  finishMessage(correlationId: string, status: string, reply: string): Promise<void>;
  saveNote(input: { owner: string; project?: string; path: string; content: string; tags?: string[] }): Promise<void>;
  findNotes(input: { query?: string; tags?: string[]; owner?: string; limit?: number }): Promise<Array<{ owner: string; path: string; content: string; tags: string }>>;
  close(): Promise<void>;
}

export function openStore(file: string): Store {
  const db = createClient({ url: `file:${file}` });

  const store: Store = {
    db,
    async init() {
      await db.executeMultiple(SCHEMA);
    },
    async createTask(input) {
      const res = await db.execute({
        sql: `insert into tasks (agent_id, channel, channel_key, source_key, input, workspace, model_used)
              values (?, ?, ?, ?, ?, ?, ?) returning *`,
        args: [input.agentId, input.channel, input.channelKey, input.sourceKey ?? null, input.input, input.workspace ?? null, input.model ?? null],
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
        sql: `select owner_agent as owner, path, content, tags from memory_notes ${where} order by updated_at desc limit ?`,
        args: [...args, input.limit ?? 20],
      });
      return res.rows as unknown as Array<{ owner: string; path: string; content: string; tags: string }>;
    },
    async close() {
      db.close();
    },
  };

  return store;
}
