# 夜航船 Nightboat

**数字员工平台**——不是"造 Agent"的编排台，而是"运营 Agent"的运营台。

- **身份**是岗位：这个 Agent 是谁、会什么、怎么说话
- **执行模式**是编制：用什么模型、什么沙箱、多少并发、哪些操作要审批
- **渠道**是工位：它在哪个群上班，一个工位只坐一个 Agent

它给 Agent 真权限（改代码、发布到生产），配审批闸门与审计；需求进来，Agent 干活、
按需找人签批、交付上线。Agent 之间通过能力注册表互相发现，缺什么能力就向拥有它的 Agent 发起请求。

> 当前状态：M0 骨架（配置、注册表、执行器、任务存储、CLI）。飞书适配器与审批在后续里程碑。

## 快速开始

```bash
npm install
npm run build

# 看有哪些 Agent、各自什么能力
node dist/src/cli.js agents

# 按能力找人（谁有 repo 能力、谁只能读、谁能发布）
node dist/src/cli.js route repo --repo cloth-manager
node dist/src/cli.js route repo --write
node dist/src/cli.js route deploy

# 按能力找人
node dist/src/cli.js discover --capability repo --repo merge-reverse

# 工作流
node dist/src/cli.js flow list
node dist/src/cli.js flow run release-with-approval --input "…"
node dist/src/cli.js flow status 1
node dist/src/cli.js flow resume 1

# 发布（提交 → 推送 → 构建 → 部署；冲突会交给 Agent 自动解决；需 deploy 授权）
node dist/src/cli.js publish 12

# 审批
node dist/src/cli.js approvals --status pending
node dist/src/cli.js approve 1 --by xinlei

# 检索记忆（笔记区文件会被自动索引）
node dist/src/cli.js recall "外套"

# 向别的 Agent 求助（同步返回对方结论）
node dist/src/cli.js ask --from dev-assistant --agent product-analyst --question "coat_task 是干什么的"

# 跑一个任务（需要 dsh 与模型网关）
DSH_BIN=/opt/echo-agent/dsh/node_modules/.bin/dsh \
DSH_HOME_DIR=/opt/echo-agent/dsh-home \
AGENT_API_KEY=sk-xxx \
node dist/src/cli.js run --agent product-analyst "coat_task 是干什么的"
```

## 目录

```
config/
  models.yaml    模型注册表（route / 字面量 / 能力档位 / 成本）
  agents.yaml    Agent 定义（身份 + 能力 + 模型列表 + 策略）
  bindings.yaml  渠道绑定（飞书 app × chat → agent）
src/
  config.ts      配置加载与交叉校验
  registry.ts    绑定解析、能力路由、模型选择（纯逻辑，有单测）
  store.ts       SQLite：任务 / 记忆 / 审计
  executor.ts    dsh headless 调用（--json / --session-id / DSH_MODEL）
  runtime.ts     工作区准备、执行、结果落库
  cli.ts         命令行
test/
  registry.test.ts
```

## 核心概念

| 概念 | 含义 |
|---|---|
| **Agent** | 身份（persona）+ 能力（capabilities）+ 模型列表 + 策略 |
| **Capability** | 插件式的功能单元：`repo` / `deploy` / `memory` / `messaging` / `permission` / `workflow` / `knowledge` |
| **Model Registry** | 模型先注册，Agent 绑一个 allow 列表 + prefer 规则，按任务类型选 |
| **Binding** | `channel + channelKey → agent`，同一 Agent 可挂多个身份 |
| **Task** | 一次执行：入队 → 执行 → 回答 / 待审批 / 失败 |

## 配置示例

```yaml
# config/agents.yaml
agents:
  - id: product-analyst
    name: 产品分析师
    persona: 只读代码与数据，产出结论。
    capabilities:
      repo:    { repo: merge-reverse, mode: read, sparse: ReversedGames/.../v0.0.787 }
      memory:  {}
      messaging: {}
    models:
      default: flash
      allow: [flash, pro, gemini]
      prefer:
        - when: { kind: long-context }
          use: gemini
```

## 推送（双远端）

仓库同时托管在内网 GitLab 和 GitHub，`git push` 一次推两边：

```bash
bash scripts/setup-remotes.sh   # 一条命令配好（GitLab fetch + 双 push）
git push origin master          # 同时推到 GitLab 和 GitHub
```

| 远端 | 地址 |
|---|---|
| origin（fetch） | `https://sc.happyelements.net/xinlei.fan/nightboat.git` |
| origin（push） | 上面这个 + `git@github.com:dafong/nightboat.git` |
| github（fetch） | `git@github.com:dafong/nightboat.git` |

GitHub 走 SSH（本机密钥已授权到 `dafong`），内网 GitLab 走 HTTPS。

## 管理界面

浏览器打开 `http://<服务器>:8090`，首次填 token（`.env` 里的 `CONSOLE_TOKEN`）。

| 页签 | 能做什么 |
|---|---|
| 概览 | Agent 一览、待审批、最近任务 |
| Agents | 改角色提示词、默认模型（保存后写回 YAML 并热重载） |
| 绑定 | 改某群绑哪个 Agent、模式、前缀路由 |
| 任务 | 看历史任务与输出，可重跑 |
| 审批 | 批准 / 拒绝（等同点飞书卡片） |
| 记忆 | 搜索、新增、删除笔记 |
| 流程 | 编辑 / 新建 / 删除工作流，直接运行 |

> 编辑会重写 YAML 文件，**原有注释会丢失**；热重载不需要重启服务。

## 部署（服务器）

```bash
# 本地打包（排除 node_modules / dist / .data）
COPYFILE_DISABLE=1 tar czf /tmp/nb.tgz --exclude node_modules --exclude dist --exclude .data .

# 注意：从包里取脚本执行，别用 current/ 里的旧脚本
rm -rf /tmp/nbx && mkdir -p /tmp/nbx
tar xzf /tmp/nb.tgz -C /tmp/nbx ./deploy/deploy.sh
scp /tmp/nb.tgz ubuntu@10.130.86.57:/tmp/
ssh ubuntu@10.130.86.57 'sudo bash /tmp/nbx/deploy/deploy.sh /tmp/nb.tgz'
```

> **必须用 deploy.sh 发布。** systemd 的工作目录是 `/opt/nightboat/current`（指向
> `releases/<时间戳>`），直接覆盖 `/opt/nightboat/dist` 不会生效——服务仍在跑旧版本，
> 且现象很隐蔽（CLI 手动执行是新代码，长连接进程是旧代码）。
> systemd 单元见 `deploy/nightboat.service`。

## 设计文档

见 [docs/platform-draft.md](docs/platform-draft.md)。

## 路线

| 阶段 | 内容 |
|---|---|
| M0 ✅ | 配置 / 注册表 / 执行器 / 任务存储 / CLI |
| M1 ✅ | 飞书适配器 + 渠道绑定生效（Friday 已在分析群上线） |
| M2 ✅ | Agent 互通：能力路由 + `nb ask` + 深度上限防循环 |
| M3 ✅ | 记忆：笔记区自动索引 + `nb recall` 检索 + 跨任务复用 |
| M4 ✅ | 审批：抽象 + 飞书卡片 + 限时授权（`repo:write` 默认要批） |
| M5 ✅ | 工作流：定义 + 人工节点 + 超时（`config/workflows.yaml`） |
