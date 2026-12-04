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
  /** 引用 providers.yaml 里的接入点 */
  provider: z.string().min(1).default('gateway'),
  model: z.string().min(1),
  tiers: z.array(z.string()).default([]),
  context: z.number().int().positive().optional(),
  vision: z.boolean().default(false),
  /** 禁用后不作为执行模式的候选 */
  enabled: z.boolean().default(true),
  costIn: z.number().nonnegative().optional(),
  costOut: z.number().nonnegative().optional(),
});
export type ModelDef = z.infer<typeof modelSchema>;

// ---------- 接入点：直连第三方 API 或 LiteLLM 一类网关 ----------

const providerSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** openai-completions 兼容 /v1/chat/completions 的网关；anthropic 走 Messages */
  api: z.enum(['openai-completions', 'anthropic-messages']).default('openai-completions'),
  baseURL: z.string().min(1),
  /** 存放密钥的环境变量名，密钥本身不落 YAML */
  apiKeyEnv: z.string().min(1),
  enabled: z.boolean().default(true),
});
export type ProviderDef = z.infer<typeof providerSchema>;

// ---------- 能力 ----------

const repoCap = z.object({
  url: z.string().min(1),
  mode: z.enum(['read', 'write']).default('write'),
  sparse: z.string().nullish(),
  /** 凭据所在环境变量名；留空用机器上的 SSH key */
  credential: z.string().nullish(),
});
const deployCap = z.object({
  script: z.string().min(1),
  /** 发布前在工作区执行的构建命令（可选） */
  build: z.string().optional(),
  /** 目标机 user@host；留空表示本机 */
  target: z.string().nullish(),
  uploadDir: z.string().default('/tmp'),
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
    /** 长答案转飞书文档 */
    doc: z.object({}).passthrough().optional(),
  })
  .passthrough();
export type Capabilities = z.infer<typeof capabilitiesSchema>;
export type CapabilityName = keyof Capabilities & string;

// ---------- Agent ----------

const taskKindSchema = z.enum(['explore', 'edit', 'verify', 'vision', 'long-context']);
export type TaskKind = z.infer<typeof taskKindSchema>;

const commandSchema = z.object({
  id: z.string().min(1),
  name: z.string().default(''),
  description: z.string().default(''),
  kind: z.enum(['builtin', 'prompt']).default('builtin'),
  /** builtin 时对应代码里的 handler 名 */
  handler: z.string().nullish(),
  /** 触发词；匹配时整条消息等于它，或它后面跟参数 */
  triggers: z.array(z.string().min(1)).min(1),
  /** 需要的能力；勾选了但没有能力时自动隐藏 */
  requires: z.string().nullish(),
  /** 触发后是否需要签批 */
  approval: z.string().nullish(),
  /** prompt 类指令的模板，{args} 会被替换 */
  prompt: z.string().nullish(),
});
export type CommandDef = z.infer<typeof commandSchema>;

const agentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  /** 引用 identities.yaml */
  identity: z.string().min(1),
  /** 引用 executions.yaml */
  execution: z.string().min(1),
  /** 谁可以批准它的自改：飞书 open_id 白名单 */
  owners: z.array(z.string()).default([]),
  /** 勾选的公共指令 id */
  commands: z.array(z.string()).default([]),
  /** 该 Agent 私有的指令（归 Agent 自己所有） */
  privateCommands: z.array(commandSchema).default([]),
});
export type AgentConfig = z.infer<typeof agentSchema>;

// ---------- 身份：能力组合 + 提示词 ----------

const answerSchema = z.object({
  /** concise：只给结论；detailed：允许展开 */
  style: z.enum(['concise', 'detailed']).default('concise'),
  /** 是否展示证据、检索过程、文件行号 */
  evidence: z.boolean().default(false),
  /** 是否汇报自测/构建结果（默认不汇报；失败仍必须说明） */
  showVerification: z.boolean().default(false),
  /** 聊天窗口里最多显示多少字 */
  maxChars: z.number().int().positive().default(1200),
  /** 超过多少字转成飞书文档（需要 doc 能力） */
  docThreshold: z.number().int().positive().default(3000),
});
export type AnswerProfile = z.infer<typeof answerSchema>;

/**
 * 指令：一个触发词对应一件具体的事。
 * builtin = 平台动作（handler 在代码里）；prompt = 展开成任务模板。
 */


const identitySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  persona: z.string().default(''),
  capabilities: capabilitiesSchema,
  answer: answerSchema.default({}),
});
export type IdentityDef = z.infer<typeof identitySchema>;

// ---------- 执行模式：harness + 模型 + 策略 ----------

const executionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  harness: z.object({
    type: z.literal('dsh').default('dsh'),
    /** 不填则用环境变量里的默认 */
    bin: z.string().optional(),
    home: z.string().optional(),
  }),
  models: z.object({
    default: z.string().min(1),
    allow: z.array(z.string()).min(1),
    prefer: z
      .array(z.object({ when: z.object({ kind: taskKindSchema }), use: z.string() }))
      .default([]),
  }),
  concurrency: z.number().int().min(1).default(5),
  taskTimeoutMin: z.number().int().min(1).default(20),
  permissionMode: z.enum(['read-only', 'workspace-write']).default('workspace-write'),
  requireApproval: z.array(z.string()).default([]),
});
export type ExecutionDef = z.infer<typeof executionSchema>;

/** 运行时展开后的 Agent：身份 + 执行模式合并 */
export interface AgentDef {
  id: string;
  name: string;
  description: string;
  identityId: string;
  executionId: string;
  persona: string;
  capabilities: Capabilities;
  answer: AnswerProfile;
  /** 生效的指令：勾选的公共指令 + 私有指令 */
  commands: CommandDef[];
  /** 可以批准它自改的人（飞书 open_id） */
  owners: string[];
  models: ExecutionDef['models'];
  policy: Pick<ExecutionDef, 'concurrency' | 'taskTimeoutMin' | 'permissionMode' | 'requireApproval'>;
  harness: ExecutionDef['harness'];
}

// ---------- 绑定 ----------

const bindingSchema = z.object({
  id: z.string().min(1),
  channel: z.string().min(1),
  channelKey: z.object({
    appId: z.string().optional(),
    chatId: z.string().optional(),
    path: z.string().optional(),
  }),
  agentId: z.string().min(1),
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

/** 从仓库地址取一个短名，用于审批范围与路由匹配 */
export function repoShortName(url: string): string {
  const base = url.split('/').filter(Boolean).pop() ?? url;
  return base.replace(/\.git$/, '');
}

export interface PlatformConfig {
  dir: string;
  /** 展开后的 Agent（身份 + 执行模式已合并），运行时只认它 */
  agents: AgentDef[];
  /** Agent 的原始声明（只含引用） */
  agentConfigs: AgentConfig[];
  identities: IdentityDef[];
  executions: ExecutionDef[];
  models: ModelDef[];
  providers: ProviderDef[];
  bindings: BindingDef[];
  workflows: WorkflowDef[];
  commands: CommandDef[];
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
  const readOptional = (name: string, fallback: unknown) => {
    const path = join(base, name);
    return existsSync(path) ? readYaml(path) : fallback;
  };

  const modelsRaw = read('models.yaml') as { models?: unknown };
  const agentsRaw = read('agents.yaml') as { agents?: unknown };
  const bindingsRaw = read('bindings.yaml') as { bindings?: unknown };
  const identitiesRaw = readOptional('identities.yaml', { identities: [] }) as { identities?: unknown };
  const executionsRaw = readOptional('executions.yaml', { executions: [] }) as { executions?: unknown };
  const workflowsRaw = readOptional('workflows.yaml', { workflows: [] }) as { workflows?: unknown };
  const commandsRaw = readOptional('commands.yaml', { commands: [] }) as { commands?: unknown };
  const providersRaw = readOptional('providers.yaml', { providers: [] }) as { providers?: unknown };

  const models = z.array(modelSchema).safeParse(modelsRaw.models);
  if (!models.success) fail('models.yaml', models.error);
  const agentConfigs = z.array(agentSchema).safeParse(agentsRaw.agents);
  if (!agentConfigs.success) fail('agents.yaml', agentConfigs.error);
  const identities = z.array(identitySchema).safeParse(identitiesRaw.identities);
  if (!identities.success) fail('identities.yaml', identities.error);
  const executions = z.array(executionSchema).safeParse(executionsRaw.executions);
  if (!executions.success) fail('executions.yaml', executions.error);
  const bindings = z.array(bindingSchema).safeParse(bindingsRaw.bindings);
  if (!bindings.success) fail('bindings.yaml', bindings.error);
  const workflows = z.array(workflowSchema).safeParse(workflowsRaw.workflows ?? []);
  if (!workflows.success) fail('workflows.yaml', workflows.error);
  const providers = z.array(providerSchema).safeParse(providersRaw.providers ?? []);
  if (!providers.success) fail('providers.yaml', providers.error);
  const commands = z.array(commandSchema).safeParse(commandsRaw.commands ?? []);
  if (!commands.success) fail('commands.yaml', commands.error);

  const providerIds = new Set(providers.data.map((p) => p.id));
  for (const model of models.data) {
    if (!providerIds.has(model.provider)) {
      throw new Error(`models.yaml: ${model.id} 引用了未注册的接入点 ${model.provider}`);
    }
  }
  const modelIds = new Set(models.data.map((m) => m.id));
  const identityById = new Map(identities.data.map((i) => [i.id, i]));
  const executionById = new Map(executions.data.map((e) => [e.id, e]));

  // 执行模式引用的模型必须存在
  for (const execution of executions.data) {
    for (const id of [
      execution.models.default,
      ...execution.models.allow,
      ...execution.models.prefer.map((p) => p.use),
    ]) {
      if (!modelIds.has(id)) throw new Error(`executions.yaml: ${execution.id} 引用了未注册的模型 ${id}`);
    }
    if (!execution.models.allow.includes(execution.models.default)) {
      throw new Error(`executions.yaml: ${execution.id} 的默认模型不在 allow 列表里`);
    }
  }

  // 展开 Agent：身份 + 执行模式
  const expanded: AgentDef[] = agentConfigs.data.map((agent) => {
    const identity = identityById.get(agent.identity);
    if (!identity) throw new Error(`agents.yaml: ${agent.id} 引用了不存在的身份 ${agent.identity}`);
    const execution = executionById.get(agent.execution);
    if (!execution) throw new Error(`agents.yaml: ${agent.id} 引用了不存在的执行模式 ${agent.execution}`);
    return {
      id: agent.id,
      name: agent.name,
      description: agent.description,
      identityId: identity.id,
      executionId: execution.id,
      persona: identity.persona,
      capabilities: identity.capabilities,
      answer: identity.answer,
      commands: [
        ...commands.data.filter((c) => agent.commands.includes(c.id)),
        ...agent.privateCommands,
      ],
      owners: agent.owners,
      models: execution.models,
      harness: execution.harness,
      policy: {
        concurrency: execution.concurrency,
        taskTimeoutMin: execution.taskTimeoutMin,
        permissionMode: execution.permissionMode,
        requireApproval: execution.requireApproval,
      },
    };
  });

  const agentIds = new Set(expanded.map((a) => a.id));

  const sharedCommandIds = new Set(commands.data.map((c) => c.id));
  const checkCommand = (command: CommandDef, where: string) => {
    if (command.kind === 'builtin' && !command.handler) {
      throw new Error(`${where}: 指令 ${command.id} 是 builtin，必须指定 handler`);
    }
    if (command.kind === 'prompt' && !command.prompt) {
      throw new Error(`${where}: 指令 ${command.id} 是 prompt，必须指定 prompt 模板`);
    }
  };
  for (const command of commands.data) checkCommand(command, 'commands.yaml');
  for (const ref of agentConfigs.data) {
    for (const id of ref.commands) {
      if (!sharedCommandIds.has(id)) {
        throw new Error(`agents.yaml: ${ref.id} 勾选了不存在的公共指令 ${id}`);
      }
    }
    for (const command of ref.privateCommands) {
      checkCommand(command, `agents.yaml(${ref.id})`);
      if (sharedCommandIds.has(command.id)) {
        throw new Error(`agents.yaml: ${ref.id} 的私有指令 ${command.id} 与公共指令重名`);
      }
    }
  }

  // 渠道排他：同一个「应用 × 群」只能绑一个 Agent
  const seen = new Map<string, string>();
  for (const binding of bindings.data) {
    if (!agentIds.has(binding.agentId)) {
      throw new Error(`bindings.yaml: ${binding.id} 指向不存在的 Agent ${binding.agentId}`);
    }
    const key = `${binding.channel}:${binding.channelKey.appId ?? ''}:${binding.channelKey.chatId ?? binding.channelKey.path ?? ''}`;
    const owner = seen.get(key);
    if (owner && owner !== binding.agentId) {
      throw new Error(`bindings.yaml: 渠道 ${key} 同时绑定了 ${owner} 和 ${binding.agentId}，一个渠道只能绑一个 Agent`);
    }
    seen.set(key, binding.agentId);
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
    agents: expanded,
    agentConfigs: agentConfigs.data,
    identities: identities.data,
    executions: executions.data,
    models: models.data,
    providers: providers.data,
    bindings: bindings.data,
    workflows: workflows.data,
    commands: commands.data,
  };
}

/** 把内存配置写回 YAML（管理界面用）。注释会丢失，格式会重排。 */
export function saveConfig(config: PlatformConfig): void {
  const write = (name: string, data: unknown) =>
    writeFileSync(join(config.dir, name), stringify(data, { lineWidth: 0 }), 'utf8');

  // agents.yaml 只存引用，身份与执行模式分开存
  const refs = config.agentConfigs;

  write('providers.yaml', { providers: config.providers });
  write('models.yaml', { models: config.models });
  write('identities.yaml', { identities: config.identities });
  write('executions.yaml', { executions: config.executions });
  write('agents.yaml', { agents: refs });
  write('bindings.yaml', { bindings: config.bindings });
  if (config.workflows.length > 0) write('workflows.yaml', { workflows: config.workflows });
  if (config.commands.length > 0) write('commands.yaml', { commands: config.commands });
}
