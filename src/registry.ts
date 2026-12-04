/**
 * 注册表：Agent 查找、渠道绑定解析、能力路由、模型选择。
 * 这一层是纯逻辑，不碰 IO，方便单测。
 */
import type {
  AgentDef,
  BindingDef,
  CapabilityName,
  ModelDef,
  PlatformConfig,
  TaskKind,
} from './config.js';

export interface ChannelKey {
  appId?: string;
  chatId?: string;
  path?: string;
}

export interface CapabilityQuery {
  capability: CapabilityName;
  /** repo 能力可指定仓库名，做精确匹配 */
  repo?: string;
  /** 排除的 Agent（避免自己问自己） */
  exclude?: string[];
  /** 要求的能力子集，例如 repo 必须可写 */
  requireWrite?: boolean;
}

export class Registry {
  private agentById = new Map<string, AgentDef>();
  private modelById = new Map<string, ModelDef>();
  private bindings: BindingDef[] = [];
  private platformConfig: PlatformConfig;

  constructor(config: PlatformConfig) {
    this.platformConfig = config;
    this.build(config);
  }

  /** 配置热重载：保持对象身份不变，替换内部索引 */
  reload(config: PlatformConfig): void {
    this.platformConfig = config;
    this.build(config);
  }

  get config(): PlatformConfig {
    return this.platformConfig;
  }

  private build(config: PlatformConfig): void {
    this.agentById = new Map();
    this.modelById = new Map();
    for (const agent of config.agents) this.agentById.set(agent.id, agent);
    for (const model of config.models) this.modelById.set(model.id, model);
    this.bindings = [...config.bindings].sort((a, b) => b.priority - a.priority);
  }

  /**
   * shared 模式：按前缀选 Agent，返回去掉前缀后的任务文本。
   * 匹配不到前缀时用绑定的默认 Agent。
   */
  routeText(binding: BindingDef, text: string): { agentId: string; text: string } {
    if (binding.mode !== 'shared') return { agentId: binding.agentId, text };
    const trimmed = text.trimStart();
    for (const route of binding.routes) {
      if (trimmed.startsWith(route.prefix)) {
        return { agentId: route.agent, text: trimmed.slice(route.prefix.length).trimStart() };
      }
    }
    return { agentId: binding.agentId, text };
  }

  agents(): AgentDef[] {
    return [...this.agentById.values()];
  }

  agent(id: string): AgentDef | undefined {
    return this.agentById.get(id);
  }

  model(id: string): ModelDef | undefined {
    return this.modelById.get(id);
  }

  capabilitiesOf(agent: AgentDef): CapabilityName[] {
    return Object.entries(agent.capabilities)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key]) => key as CapabilityName);
  }

  /** 渠道身份 → Agent。多个绑定命中时取 priority 最高的。 */
  resolveBinding(channel: string, key: ChannelKey): BindingDef | null {
    const matches = this.bindings.filter((binding) => {
      if (binding.channel !== channel) return false;
      const k = binding.channelKey;
      if (k.appId && k.appId !== key.appId) return false;
      if (k.chatId && k.chatId !== key.chatId) return false;
      if (k.path && k.path !== key.path) return false;
      return true;
    });
    return matches[0] ?? null;
  }

  /**
   * 按能力找人。排序：精确匹配仓库 > 有余量 > 声明顺序。
   * 找不到返回空数组，由调用方决定"没人能做"怎么办。
   */
  findAgents(query: CapabilityQuery): AgentDef[] {
    const exclude = new Set(query.exclude ?? []);
    const candidates = this.agents().filter((agent) => {
      if (exclude.has(agent.id)) return false;
      const cap = agent.capabilities[query.capability];
      if (cap === undefined || cap === null) return false;

      if (query.capability === 'repo') {
        const repo = agent.capabilities.repo;
        if (!repo) return false;
        if (query.repo && repo.repo !== query.repo) return false;
        if (query.requireWrite && repo.mode !== 'write') return false;
      }
      return true;
    });

    const score = (agent: AgentDef): number => {
      const repo = agent.capabilities.repo;
      let s = 0;
      if (query.repo && repo?.repo === query.repo) s -= 10; // 精确命中仓库优先
      if (query.requireWrite && repo?.mode === 'write') s -= 5;
      return s;
    };

    return candidates.sort((a, b) => score(a) - score(b));
  }

  /**
   * 按任务类型选模型：显式指定 > prefer 规则 > default。
   * 显式指定的模型必须在该 Agent 的 allow 列表内。
   */
  pickModel(agent: AgentDef, kind: TaskKind | undefined, explicit?: string): ModelDef {
    const allow = new Set(agent.models.allow);

    if (explicit) {
      if (!allow.has(explicit)) {
        throw new Error(`Agent ${agent.id} 不允许使用模型 ${explicit}（allow: ${agent.models.allow.join(', ')}）`);
      }
      return this.requireModel(explicit);
    }

    if (kind) {
      const rule = agent.models.prefer.find((p) => p.when.kind === kind);
      if (rule && allow.has(rule.use)) return this.requireModel(rule.use);
    }

    return this.requireModel(agent.models.default);
  }

  /** 任务类型粗判：有图 → vision；超长 → long-context；其余交给 default */
  inferKind(input: { text: string; hasImage?: boolean; tokensEstimate?: number }): TaskKind | undefined {
    if (input.hasImage) return 'vision';
    if ((input.tokensEstimate ?? 0) > 100_000) return 'long-context';
    return undefined;
  }

  private requireModel(id: string): ModelDef {
    const model = this.modelById.get(id);
    if (!model) throw new Error(`未注册的模型: ${id}`);
    return model;
  }
}
