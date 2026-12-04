# Nightboat · 云端智能体平台 设计草案 v0.2

> 状态：草案，待评审
> 仓库：https://sc.happyelements.net/xinlei.fan/nightboat.git
> 定位：平台本身，与任何具体业务应用解耦；cloth-manager 是它的第一个用户
> 日期：2026-12-04（v0.2 按评审意见修订：去掉租户、记忆统一、审批抽象化、新增 Agent 注册与能力路由）

---

## 1. 一句话

定义 Agent（一组能力的组合）→ 绑定渠道身份 → 接需求 → 执行 → 按需找人审批 → 落地。Agent 之间通过**能力注册表**互相发现，缺什么能力就向拥有它的 Agent 发起请求。

## 2. 边界

| | 平台（Nightboat） | 应用（如 cloth-manager） |
|---|---|---|
| 关心什么 | Agent 怎么定义、怎么互相找到、怎么授权、怎么审批、怎么接渠道 | 业务规则、代码、部署、数据结构 |
| 不该出现 | 服装需求、套系、部件这些词 | 飞书长连接、沙箱、任务队列这些机制 |

## 3. 核心概念

### 3.1 Agent

```
Agent = 身份（persona）+ 能力（capabilities）+ 策略（policy）+ 记忆
```

### 3.2 Capability（能力）

**能力是插件，仓库只是其中一种。** 每个能力声明：提供什么工具、需要什么权限、往提示词注入什么。

| 能力 | 提供 | 权限 |
|---|---|---|
| `repo` | 检出/读写仓库、跑命令、产出 diff | `repo:read` / `repo:write` |
| `deploy` | 构建与发布（依赖 `repo`） | `deploy:execute` |
| `memory` | 记忆读写与检索 | 自身命名空间 |
| `messaging` | 向其他 Agent 发消息 | `agent:send` |
| `permission` | 发起/审批权限申请 | `permission:grant` |
| `workflow` | 启动与推进流程 | `workflow:run:<name>` |
| `knowledge` | 检索外部知识 | `knowledge:read:<scope>` |

```yaml
id: product-analyst
persona: 你是产品分析师，只读代码与数据，产出结论。
capabilities:
  - repo:    { repo: merge-reverse, mode: read, sparse: ReversedGames/.../v0.0.787 }
  - memory:  {}
  - messaging: {}
```

```yaml
id: dev-assistant
persona: 你是开发助理，负责把需求变成上线代码。
capabilities:
  - repo:   { repo: cloth-manager, mode: write }
  - deploy: { script: /opt/cloth-manager/bin/deploy.sh }
  - memory: {}
  - messaging: {}
```

### 3.3 Model Registry（模型层抽象）

模型不写死在 Agent 上，而是先注册、再绑定列表、最后按任务选。

```yaml
# models.yaml —— 平台级模型注册表
models:
  - id: flash
    route: gateway
    model: deepseek/deepseek-v4-flash
    tiers: [fast, cheap]
    context: 262144
    vision: false
  - id: pro
    route: gateway
    model: deepseek/deepseek-v4-pro
    tiers: [strong]
    context: 262144
  - id: claude
    route: gateway
    model: anthropic/claude-sonnet-5-5
    tiers: [strong, vision]
    context: 200000
  - id: gemini
    route: gateway
    model: gemini/gemini-4-hydrogen
    tiers: [long-context, vision]
    context: 1000000
```

Agent 绑一个**模型列表 + 默认值**，并可以声明"什么任务用什么"：

```yaml
id: dev-assistant
models:
  default: flash
  allow: [flash, pro, claude]
  prefer:
    - when: { kind: explore }   → flash     # 找文件、读代码
    - when: { kind: edit }      → flash     # 改代码
    - when: { kind: verify }    → pro       # 自检、跑测试失败后定位
    - when: { kind: vision }    → claude    # 看图
```

选模型的三个来源，优先级从高到低：

1. **任务显式指定**：用户说"用强模型"，或 workflow 步骤里写了 `model: pro`；
2. **Agent 的 prefer 规则**：平台按任务类型打标（explore / edit / verify / vision / long-context）；
3. **Agent 的 default**。

执行侧怎么落地（已验证）：DSH 的 profile patch 里 `model` 读环境变量，平台每次 spawn 时设 `DSH_MODEL`：

```yaml
- id: agent-default-model
  config:
    provider: gateway
    model: !!js process.env.DSH_MODEL ?? 'deepseek/deepseek-v4-flash'
```

```bash
DSH_MODEL=anthropic/claude-sonnet-5-5 dsh headless ...
```

**中途换模型**：会话可续跑，所以平台可以在同一会话上换模型再续——Agent 输出 `[[USE_MODEL pro]]` 时，平台结束本轮、用新模型 `--session-id` 续上，上下文不丢。适合"便宜模型探索、强模型复核"的两段式。

**成本记账**：每个 Task 记录 `model_used` 与 token 用量，按 Agent 汇总；超预算时降级到 `cheap` 档或直接拒绝（见 §9）。

### 3.4 Agent Registry 与能力路由

**这是 Agent 互相求助的基础。** Agent 不记对方的 id，而是按"我要什么能力"去查注册表。

```ts
// 平台提供给 Agent 的元能力
discover({ capability, scope?, excluding? }) → AgentRef[]
ask({ to?, capability?, scope?, question })  → Message
handoff({ to?, capability?, scope?, task })  → Message
```

解析顺序：

1. 精确匹配能力 + scope（如 `repo:read` + `repo:merge-reverse`）；
2. 匹配能力，忽略 scope（谁都有这个能力时按空闲度/成本排序）；
3. 无人具备 → 生成一条 `unroutable` 记录，回给发起方"没人能做"，并由平台决定是否升级给人。

匹配时排序依据：`enabled` → 权限是否满足 → 是否空闲 → 最近成功率 → 成本。

Agent 的能力在注册时声明，也可以运行时申请（见 3.8），**路由只看"当前有效能力"**。

### 3.5 Binding（渠道身份绑定）

```
binding = (channel, channel_key, agent_id, mode, options)
```

| mode | 含义 |
|---|---|
| `dedicated` | 一个机器人只服务一个 Agent |
| `shared` | 同群多 Agent 共用一个机器人，靠前缀区分 |
| `router` | 先由"分诊 Agent"接住，再转给合适的 Agent |

同一个 Agent 可以挂多个绑定（多个群、多个机器人）；同一个渠道身份也可以被多条 binding 覆盖时按优先级取第一条。

### 3.6 Task（执行单元）

```
queued → running → answered            （只回答，无改动）
                 → awaiting_approval    （等审批）
                 → needs_input          （需要澄清）
                 → failed / rejected / done
```

属性：`resumable`（重启按会话续跑）、`idempotent`（按来源消息去重）、`trace`（记录它调用过哪些 Agent）。

### 3.7 Memory（记忆）：统一

**已定：记忆统一，不按 Agent 隔离存储。** 一个部署内共享一套记忆，用标签区分来源与可见性。

| 层级 | 内容 | 可见性 |
|---|---|---|
| `block` | Agent 自带的结构化记忆（角色、偏好、约定） | 该 Agent 读写，其他 Agent 只读 |
| `note` | 可复用物料（脚本、结论、索引） | **默认全员可读**，按 `tags` 检索 |
| `episode` | 任务摘要与决策记录 | 全员可读，保留 N 天 |

写入：只有 Agent 显式调用记忆工具才写，不自动摘要全量对话。检索先关键词 + 标签，规模上来再加向量。

好处是分析师写的索引，开发助理直接能用；代价是需要 `owner` 字段和审计，避免互相覆盖——同名 note 按 `owner` 分版本，最后写入者可见。

### 3.8 Message（Agent 间通信）

| 模式 | 语义 | 用途 |
|---|---|---|
| `ask` | 请求 + 等回复（`correlation_id`） | "这个配置项什么意思？" |
| `handoff` | 移交任务 + 期望产物 | "这个需求你来做，做完回我" |
| `reply` | 对 ask/handoff 的回应 | |
| `notify` | 单向通知 | "我发布了 v1.2" |

发起 `ask` 后当前轮结束（不阻塞），被问方处理完写 `reply`，发起方用会话续跑被重新唤起。消息带 `depth`，超过 3 层拒绝，防循环求助。

### 3.9 Approval（审批）：结构里是抽象，渲染在渠道

**已定：审批是平台内的抽象，不绑定具体渠道。**

```ts
ApprovalRequest {
  id, subject,            // 审什么：一句话 + 结构化 payload
  requestedBy,            // agent 或人
  approvers,              // 人 或 权限管理者 Agent
  channelBindingId,       // 走哪个渠道送出去
  template,               // 用哪个卡片模板
  timeout, onTimeout,     // 超时策略：escalate / auto-deny
  status                  // pending | approved | denied | expired
}
```

流程：

```
Agent 缺权限 / 流程需要人点头
  → 平台建 ApprovalRequest
  → 选渠道绑定（见 3.9）
  → 渠道用它的卡片模板渲染并推送
  → 人（或审批 Agent）点击
  → 渠道把点击归一化成 {approved, by, at}
  → 写 grants / 推进 workflow
```

**关键点**：`ApprovalRequest` 只描述"谁、审什么、超时怎么办"，**不知道飞书长什么样**。换渠道（邮件、企业微信、网页）只是换适配器。

### 3.10 Channel（渠道）：适配器 + 卡片模板

一个渠道 = 收消息 + 发消息 + 一套卡片模板。

```ts
interface Channel {
  id: string;                       // feishu | email | web
  receive(event): IncomingEvent;    // 归一化入站
  send(ref, message): void;         // 出站
  render(templateId, payload): unknown;  // 渠道自己的卡片结构
  parseAction(payload): Action;     // 按钮点击 → {kind, value}
}
```

| 渠道 | 卡片类型 | 备注 |
|---|---|---|
| `feishu` | 交互卡片（按钮、选项、链接） | 第一实现，沿用现网模板 |
| `email` | HTML + 链接确认 | 后置 |
| `web` | 管理界面里的待办列表 | 后置 |

模板按渠道各写一套（`templates/feishu/approval.json`、`templates/feishu/task-status.json`），平台只传语义化 payload：`{title, subject, fields[], actions[], footer}`。

### 3.11 Workflow（固定流程）

最小状态机，不做通用 BPMN：

```yaml
id: release-with-approval
steps:
  - { id: dev,    type: agent_task,     agent: dev-assistant, input: "{{request}}" }
  - { id: review, type: human_approval, approvers: [xinlei], timeout: 24h, on_timeout: escalate }
  - { id: deploy, type: agent_task,     agent: dev-assistant, input: "发布 {{dev.commit}}" }
```

步骤类型四种：`agent_task` / `human_approval` / `wait` / `branch`。每步落库，重启从断点继续。

## 4. 数据模型（草案）

```sql
-- 模型注册表
models(id, route, model, tiers_json, context_window, vision, cost_in, cost_out)
-- Agent 的模型列表：default + allowlist + prefer 规则
agent_models(agent_id, model_id, is_default, prefer_json, priority)

agents(id, name, persona, policy_json)
agent_capabilities(id, agent_id, cap_type, config_json, enabled)
bindings(id, channel, channel_key, agent_id, mode, options_json, priority)

tasks(id, agent_id, source_channel, source_key, input, status,
      workspace, session_id, summary, artifact_json, error, interrupted, trace_json,
      model_used, tokens_in, tokens_out, cost)

-- 记忆：统一存储，按 owner/标签区分
memory_blocks(id, agent_id, label, value)
memory_notes(id, owner_agent, project, path, content_hash, tags, updated_at)
episodes(id, agent_id, task_id, summary, created_at)

messages(id, from_agent, to_agent, kind, correlation_id, depth,
         payload_json, status, deadline)

approvals(id, subject, payload_json, requested_by, approvers_json,
          binding_id, template, timeout_at, on_timeout, status, decided_by, decided_at)
grants(id, agent_id, capability, scope, granted_by, expires_at)

workflow_defs(id, name, definition_json)
workflow_runs(id, def_id, status, current_step, context_json)
workflow_steps(run_id, step_id, status, output_json)

audit_log(id, actor_type, actor_id, action, entity, entity_id, diff_json, at)
```

## 5. 运行时

```
渠道（飞书/邮件/网页） ──▶ IncomingEvent
                              │
                         router：binding → agent
                              │
                         scheduler（每 Agent 并发 1）
                              │
                    executor：DSH headless（沙箱/会话/续跑）
                              │
        ┌─────────────┬───────┴────────┬──────────────┐
     答案/改动      记忆写入        Agent 消息      审批请求
        │             │                │              │
     回复渠道       memory 表       messages 表     approvals 表
                                                      │
                                                渠道渲染卡片
```

单进程起步（Node + SQLite），执行器复用 DSH——`--session-id` 续跑、`--permission-mode` 控制沙箱、`--add-dir` 挂记忆目录、`DSH_MODEL` 换模型，均已验证。

## 6. 从 cloth-manager 拆什么

| 现在 | 去处 |
|---|---|
| `apps/bot/src/main.ts` 长连接、命令 | `apps/gateway-feishu` |
| `apps/bot/src/worker.ts` 队列/工作区/发布 | `packages/runtime` |
| `apps/bot/src/dsh.ts` | `packages/executor-dsh` |
| `apps/bot/src/card.ts` | `apps/gateway-feishu/templates` |
| `apps/bot/src/allowlist.ts` | `packages/authz` |
| `channels.json` | `agents` + `bindings` 表 |

## 7. 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| M0 ✅ | agents/bindings/capabilities + 注册表 + 飞书适配器 + DSH 执行器 | 配置一个 Agent，群里 @ 它能跑通需求 |
| M1 | 记忆统一：block/note + 检索 | 新任务能用到上一轮写的脚本/结论 |
| M2 ✅ | Agent 互通：能力路由 + `nb ask`（同步）+ 深度上限 | 开发助理按能力向分析师提问，拿到结论 |
| M3 ✅ | 审批：抽象 + 飞书模板 + 限时授权 | 分析师申请写权限，人点批准后生效 |
| M4 ✅ | 工作流：定义 + 人工节点 + 超时 | "分析→审批→执行" 跑通 |
| M5 | 迁移：cloth-manager 作为第一个用户 | 现网功能不退化 |

## 8. 已定决策

| # | 决策 | 理由 |
|---|---|---|
| D1 | 不做多租户，**单独部署** | 一个部署 = 一个团队/项目，数据与渠道天然隔离；将来对外提供时再加 `tenant_id`，不改结构 |
| D2 | 记忆统一 | 一个部署内共享，按 `owner` + `tags` 区分；避免"每个 Agent 各记一份、互相看不见" |
| D3 | 审批是抽象，渲染在渠道 | 平台只描述"审什么、谁审、超时如何"，飞书卡片由渠道模板实现 |
| D4 | 先配置 + API，不做管理界面 | 等第二个 Agent 真正跑起来再做表单，否则容易做一堆没人用的界面 |
| D5 | 单独部署 | 一个部署 = 一个团队；不引入 `tenant_id`，Agent 间靠能力与权限隔离 |
| D6 | 模型是一层抽象，Agent 绑一个模型列表 | 同一 Agent 可按任务选不同模型，兼顾质量与成本 |

## 9. 未决

1. **审批人如何解析**：固定配置、按群成员、还是接飞书原生审批？（倾向：配置 + 群成员兜底）
2. **预算与限额**：每个 Agent 独立 token 预算？（倾向：独立，超限降级到 `cheap` 档，再超则拒绝并通知人）
3. **模型选择的打标**：任务类型（explore/edit/verify/vision）谁来打？平台按输入特征判断，还是让 Agent 自己声明？倾向后者为主、平台兜底。
4. **记忆检索**：什么时候上向量检索？（触发条件：note 超过 500 条）

## 10. 风险

| 风险 | 影响 | 应对 |
|---|---|---|
| 平台做太久，业务需求没人接 | 丧失价值 | 先用 cloth-manager 当唯一用户跑通 |
| Agent 连环求助 | 成本爆炸 | `depth` 上限 3 + 消息计入审计 |
| 权限模型过细 | 没人愿意配 | 先四档：读 / 写 / 发布 / 管理 |
| 沙箱逃逸 | 生产事故 | 独立用户 + 只挂任务目录 + 发布白名单 |
