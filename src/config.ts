/**
 * 配置加载：models.yaml / agents.yaml / bindings.yaml
 * 平台只认这三类定义，业务相关内容一律不进平台。
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';

// ---------- 模型 ----------

const modelSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().optional(),
  route: z.string().default('gateway'),
  model: z.string().min(1),
  tiers: z.array(z.string()).default([]),
  context: z.number().int().positive().optional(),
  vision: z.boolean().default(false),
  costIn: z.number().nonnegative().optional(),
  costOut: z.number().nonnegative().optional(),
});
export type ModelDef = z.infer<typeof modelSchema>;

// ---------- 能力 ----------

const repoCap = z.object({
  repo: z.string().min(1),
  mode: z.enum(['read', 'write']).default('read'),
  sparse: z.string().nullish(),
});
const deployCap = z.object({
  script: z.string().min(1),
  /** 发布前在工作区执行的构建命令（可选） */
  build: z.string().optional(),
});

const capabilitiesSchema = z
  .object({
    repo: repoCap.optional(),
    deploy: deployCap.optional(),
    memory: z.object({}).passthrough().optional(),
    messaging: z.object({}).passthrough().optional(),
    permission: z.object({}).passthrough().optional(),
    workflow: z.object({}).passthrough().optional(),
    knowledge: z.object({}).passthrough().optional(),
  })
  .passthrough();
export type Capabilities = z.infer<typeof capabilitiesSchema>;
export type CapabilityName = keyof Capabilities & string;

// ---------- Agent ----------

const taskKindSchema = z.enum(['explore', 'edit', 'verify', 'vision', 'long-context']);
export type TaskKind = z.infer<typeof taskKindSchema>;

const agentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  persona: z.string().default(''),
  capabilities: capabilitiesSchema,
  models: z.object({
    default: z.string().min(1),
    allow: z.array(z.string()).min(1),
    prefer: z
      .array(z.object({ when: z.object({ kind: taskKindSchema }), use: z.string() }))
      .default([]),
  }),
  policy: z
    .object({
      concurrency: z.number().int().min(1).default(1),
      taskTimeoutMin: z.number().int().min(1).default(20),
      permissionMode: z.enum(['read-only', 'workspace-write']).default('workspace-write'),
      /** 需要审批的能力，格式 "capability" 或 "capability:write" */
      requireApproval: z.array(z.string()).default([]),
    })
    .default({}),
});
export type AgentDef = z.infer<typeof agentSchema>;

// ---------- 绑定 ----------

const routeSchema = z.object({
  prefix: z.string().min(1),
  agent: z.string().min(1),
});

const bindingSchema = z.object({
  id: z.string().min(1),
  channel: z.string().min(1),
  channelKey: z.object({
    appId: z.string().optional(),
    chatId: z.string().optional(),
    path: z.string().optional(),
  }),
  agentId: z.string().min(1),
  mode: z.enum(['dedicated', 'shared', 'router']).default('dedicated'),
  /** shared 模式下的前缀路由：@bot 开发 xxx → dev-assistant */
  routes: z.array(routeSchema).default([]),
  priority: z.number().int().default(0),
});
export type BindingDef = z.infer<typeof bindingSchema>;

// ---------- 工作流 ----------

const stepSchema = z.discriminatedUnion('type', [
  z.object({
    id: z.string().min(1),
    type: z.literal('agent_task'),
    agent: z.string().min(1),
    input: z.string(),
    model: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal('human_approval'),
    subject: z.string().default('需要审批'),
    approvers: z.array(z.string()).default([]),
    timeout: z.string().default('24h'),
    on_timeout: z.enum(['deny', 'escalate']).default('deny'),
  }),
  z.object({ id: z.string().min(1), type: z.literal('wait'), seconds: z.number().int().positive().default(1) }),
]);

const workflowSchema = z.object({
  id: z.string().min(1),
  name: z.string().default(''),
  steps: z.array(stepSchema).min(1),
});
export type WorkflowDef = z.infer<typeof workflowSchema>;
export type WorkflowStep = z.infer<typeof stepSchema>;

// ---------- 汇总 ----------

export interface PlatformConfig {
  dir: string;
  agents: AgentDef[];
  models: ModelDef[];
  bindings: BindingDef[];
  workflows: WorkflowDef[];
}

function readYaml(path: string): unknown {
  return parse(readFileSync(path, 'utf8'));
}

function fail(file: string, err: z.ZodError): never {
  const detail = err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
  throw new Error(`${file} 配置不合法: ${detail}`);
}

export function loadConfig(dir = process.env.NIGHTBOAT_CONFIG ?? 'config'): PlatformConfig {
  const base = resolve(dir);
  const read = (name: string) => {
    const path = join(base, name);
    if (!existsSync(path)) throw new Error(`缺少配置文件: ${path}`);
    return readYaml(path);
  };

  const modelsRaw = read('models.yaml') as { models?: unknown };
  const agentsRaw = read('agents.yaml') as { agents?: unknown };
  const bindingsRaw = read('bindings.yaml') as { bindings?: unknown };
  const workflowsRaw = existsSync(join(base, 'workflows.yaml'))
    ? (readYaml(join(base, 'workflows.yaml')) as { workflows?: unknown })
    : { workflows: [] };

  const models = z.array(modelSchema).safeParse(modelsRaw.models);
  if (!models.success) fail('models.yaml', models.error);
  const agents = z.array(agentSchema).safeParse(agentsRaw.agents);
  if (!agents.success) fail('agents.yaml', agents.error);
  const bindings = z.array(bindingSchema).safeParse(bindingsRaw.bindings);
  if (!bindings.success) fail('bindings.yaml', bindings.error);
  const workflows = z.array(workflowSchema).safeParse(workflowsRaw.workflows ?? []);
  if (!workflows.success) fail('workflows.yaml', workflows.error);

  const modelIds = new Set(models.data.map((m) => m.id));
  const agentIds = new Set(agents.data.map((a) => a.id));

  // 交叉校验：引用了不存在的模型或 Agent，启动就报错，别等到运行时
  for (const agent of agents.data) {
    for (const id of [agent.models.default, ...agent.models.allow, ...agent.models.prefer.map((p) => p.use)]) {
      if (!modelIds.has(id)) throw new Error(`agents.yaml: ${agent.id} 引用了未注册的模型 ${id}`);
    }
    if (!agent.models.allow.includes(agent.models.default)) {
      throw new Error(`agents.yaml: ${agent.id} 的 default 模型 ${agent.models.default} 不在 allow 列表里`);
    }
  }
  for (const binding of bindings.data) {
    if (!agentIds.has(binding.agentId)) {
      throw new Error(`bindings.yaml: ${binding.id} 指向不存在的 Agent ${binding.agentId}`);
    }
    for (const route of binding.routes) {
      if (!agentIds.has(route.agent)) {
        throw new Error(`bindings.yaml: ${binding.id} 的前缀 ${route.prefix} 指向不存在的 Agent ${route.agent}`);
      }
    }
  }

  for (const workflow of workflows.data) {
    for (const step of workflow.steps) {
      if (step.type === 'agent_task' && !agentIds.has(step.agent)) {
        throw new Error(`workflows.yaml: ${workflow.id}/${step.id} 指向不存在的 Agent ${step.agent}`);
      }
    }
  }

  return {
    dir: base,
    agents: agents.data,
    models: models.data,
    bindings: bindings.data,
    workflows: workflows.data,
  };
}

/** 把内存配置写回 YAML（管理界面用）。注释会丢失，格式会重排。 */
export function saveConfig(config: PlatformConfig): void {
  const write = (name: string, data: unknown) =>
    writeFileSync(join(config.dir, name), stringify(data, { lineWidth: 0 }), 'utf8');

  write('models.yaml', { models: config.models });
  write('agents.yaml', { agents: config.agents });
  write('bindings.yaml', { bindings: config.bindings });
  if (config.workflows.length > 0) write('workflows.yaml', { workflows: config.workflows });
}
