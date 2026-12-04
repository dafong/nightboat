# Friday 飞书权限清单（对照 Echo）

> 来源：通过飞书开放平台 API 导出的 Echo 应用版本配置。
> 生成时间：2026-12-04

## 现状对比

| 项 | Echo | Friday |
|---|---|---|
| 权限数 | 160 | 读不到（缺 `application:application:self_manage`） |
| 卡片回调 | `card.action.trigger`（长连接） | **未配置** |
| 事件订阅 | 接收消息、消息已读、reaction 增删 | 接收消息 |

## 需要同时配置的事件与回调

| 类型 | 名称 | 说明 |
|---|---|---|
| 回调 | `card.action.trigger` | 审批卡片的「批准 / 拒绝」按钮，**必须配** |
| 事件 | `im.message.receive_v1` | 接收消息（已配） |
| 事件 | `im.message.message_read_v1` | 消息已读 |
| 事件 | `im.message.reaction.created_v1` | 消息被 reaction |
| 事件 | `im.message.reaction.deleted_v1` | 取消 reaction |

## 权限清单

★ = Nightboat 当前或近期会用到的能力；其余为 Echo 的历史授权（多为 lark 技能库所需）。

### im（20）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `im:chat.members:read` | 查看群成员 | ★ |
| `im:chat.members:write_only` | 添加、移除群成员 |  |
| `im:chat:create` | 创建群 |  |
| `im:chat:read` | 查看群信息 | ★ |
| `im:chat:update` | 更新群信息 |  |
| `im:message` | 获取与发送单聊、群组消息 | ★ |
| `im:message.group_at_msg:readonly` | 获取群组中用户@机器人消息 | ★ |
| `im:message.group_msg` | 获取群组中所有消息（敏感权限） |  |
| `im:message.group_msg:get_as_user` | 以用户身份获取群聊消息 |  |
| `im:message.p2p_msg:get_as_user` | 以用户身份获取单聊群消息 |  |
| `im:message.p2p_msg:readonly` | 读取用户发给机器人的单聊消息 | ★ |
| `im:message.pins:read` | 查看 Pin 消息 |  |
| `im:message.pins:write_only` | 添加、 取消 Pin 消息 |  |
| `im:message.reactions:read` | 查看消息表情回复 | ★ |
| `im:message.reactions:write_only` | 发送、删除消息表情回复 |  |
| `im:message.send_as_user` | 以用户身份发送消息 |  |
| `im:message:readonly` | 获取单聊、群组消息 | ★ |
| `im:message:send_as_bot` | 以应用的身份发消息 | ★ |
| `im:message:send_multi_users` | 给多个用户批量发消息 |  |
| `im:resource` | 获取与上传图片或文件资源  | ★ |

### cardkit（2）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `cardkit:card:read` | 获取卡片信息 | ★ |
| `cardkit:card:write` | 创建与更新卡片 | ★ |

### contact（5）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `contact:contact.base:readonly` | 获取通讯录基本信息 |  |
| `contact:user.base:readonly` | 获取用户基本信息 | ★ |
| `contact:user.basic_profile:readonly` | 获取用户的基本信息 | ★ |
| `contact:user.email:readonly` | 获取用户邮箱信息 | ★ |
| `contact:user:search` | 搜索用户 |  |

### docx（3）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `docx:document:create` | 创建新版文档 | ★ |
| `docx:document:readonly` | 查看新版文档 | ★ |
| `docx:document:write_only` | 编辑新版文档 | ★ |

### docs（17）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `docs:doc:readonly` | 查看、评论和导出文档 | ★ |
| `docs:document.comment:create` | 添加、回复云文档中的评论 |  |
| `docs:document.comment:delete` | 删除云文档中的评论 |  |
| `docs:document.comment:read` | 获取云文档中的评论 |  |
| `docs:document.comment:update` | 修改云文档中的评论 |  |
| `docs:document.comment:write_only` | 回复、修改、删除云文档中的评论 |  |
| `docs:document.content:read` | 查看云文档内容 |  |
| `docs:document.media:download` | 下载云文档中的图片和附件 |  |
| `docs:document.media:upload` | 上传图片和附件到云文档中 |  |
| `docs:document:copy` | 复制云文档 |  |
| `docs:document:export` | 导出云文档 |  |
| `docs:document:import` | 查看、创建云文档导入任务 |  |
| `docs:event:subscribe` | 订阅云文档事件 |  |
| `docs:permission.member:apply` | 申请云文档权限 |  |
| `docs:permission.member:auth` | 判断当前用户是否有云文档权限 |  |
| `docs:permission.member:create` | 添加云文档协作者 | ★ |
| `docs:permission.member:transfer` | 转移云文档的所有权 |  |

### drive（5）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `drive:drive.metadata:readonly` | 查看云空间中文件元数据 |  |
| `drive:file:download` | 下载云空间下的文件 | ★ |
| `drive:file:upload` | 上传文件 | ★ |
| `drive:file:view_record:readonly` | 获取文档访问记录 |  |
| `drive:quota_detail:read_one` | 查看自身容量信息 |  |

### search（2）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `search:docs:read` | 搜索云文档 |  |
| `search:message` | 获取消息搜索结果 |  |

### wiki（13）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `wiki:member:create` | 新增知识空间成员 |  |
| `wiki:member:retrieve` | 查看知识空间成员列表 |  |
| `wiki:member:update` | 更新知识空间成员 |  |
| `wiki:node:copy` | 创建知识空间节点副本 |  |
| `wiki:node:create` | 创建知识空间节点 |  |
| `wiki:node:move` | 移动知识空间节点 |  |
| `wiki:node:read` | 查看知识空间节点信息 |  |
| `wiki:node:retrieve` | 查看知识空间节点列表 |  |
| `wiki:node:update` | 更新知识空间节点信息 |  |
| `wiki:space:read` | 查看知识空间信息 |  |
| `wiki:space:retrieve` | 查看知识空间列表 |  |
| `wiki:space:write_only` | 创建、更新知识空间 |  |
| `wiki:wiki:readonly` | 查看知识库 |  |

### sheets（5）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `sheets:spreadsheet.meta:read` | 查询电子表格元信息 |  |
| `sheets:spreadsheet.meta:write_only` | 修改电子表格元信息 |  |
| `sheets:spreadsheet:create` | 创建电子表格 |  |
| `sheets:spreadsheet:read` | 查看电子表格 |  |
| `sheets:spreadsheet:write_only` | 编辑电子表格 |  |

### slides（4）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `slides:presentation:create` | 创建幻灯片 |  |
| `slides:presentation:read` | 查看幻灯片 |  |
| `slides:presentation:update` | 编辑幻灯片 |  |
| `slides:presentation:write_only` | 创建及编辑幻灯片 |  |

### bitable（1）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `bitable:app:readonly` | 查看、评论和导出多维表格 |  |

### base（41）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `base:app:copy` | 复制多维表格 |  |
| `base:app:create` | 创建多维表格 |  |
| `base:app:read` | 获取多维表格信息 |  |
| `base:app:update` | 更新多维表格 |  |
| `base:block:create` | 创建多维表格组件 |  |
| `base:block:delete` | 删除多维表格组件 |  |
| `base:block:read` | 读取多维表格组件 |  |
| `base:block:update` | 更新多维表格组件 |  |
| `base:dashboard:create` | 创建仪表盘 |  |
| `base:dashboard:delete` | 删除仪表盘 |  |
| `base:dashboard:read` | 获取仪表盘信息 |  |
| `base:dashboard:update` | 更新仪表盘 |  |
| `base:field:create` | 新增字段 |  |
| `base:field:delete` | 删除字段 |  |
| `base:field:read` | 获取字段信息 |  |
| `base:field:update` | 更新字段 |  |
| `base:form:create` | 创建表单问卷 |  |
| `base:form:delete` | 删除表单问卷 |  |
| `base:form:read` | 获取表单数据 |  |
| `base:form:update` | 更新表单数据 |  |
| `base:history:read` | 读取多维表格历史记录 |  |
| `base:record:create` | 新增记录 |  |
| `base:record:delete` | 删除记录 |  |
| `base:record:read` | 检索特定记录 |  |
| `base:record:update` | 更新记录 |  |
| `base:role:create` | 新增自定义角色 |  |
| `base:role:delete` | 删除自定义角色 |  |
| `base:role:read` | 查询自定义角色 |  |
| `base:role:update` | 更新自定义角色 |  |
| `base:table:create` | 新增数据表 |  |
| `base:table:delete` | 删除数据表 |  |
| `base:table:read` | 获取数据表信息 |  |
| `base:table:update` | 更新数据表 |  |
| `base:template:read` | 读取多维表格模板 |  |
| `base:view:read` | 检索视图 |  |
| `base:view:write_only` | 新增、更新、删除视图 |  |
| `base:workflow:create` | 创建自动化流程/工作流 |  |
| `base:workflow:delete` | 删除自动化流程/工作流 |  |
| `base:workflow:read` | 查看自动化流程/工作流 |  |
| `base:workflow:update` | 更新自动化流程/工作流 |  |
| `base:workspace:list` | 列出多维表格空间 |  |

### approval（4）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `approval:instance:read` | 获取审批实例详情 |  |
| `approval:instance:write` | 操作审批实例 |  |
| `approval:task:read` | 获取任务基本信息 |  |
| `approval:task:write` | 处理审批任务 |  |

### calendar（9）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `calendar:calendar.event:create` | 创建日程 |  |
| `calendar:calendar.event:delete` | 删除日程 |  |
| `calendar:calendar.event:read` | 读取日程信息 |  |
| `calendar:calendar.event:update` | 更新日程 |  |
| `calendar:calendar.free_busy:read` | 读取日历忙闲信息 |  |
| `calendar:calendar:create` | 创建日历 |  |
| `calendar:calendar:delete` | 删除日历 |  |
| `calendar:calendar:read` | 读取日历信息 |  |
| `calendar:calendar:update` | 更新日历 |  |

### task（5）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `task:comment:write` | 查看、创建、更新、删除任务评论 |  |
| `task:task:read` | 查看任务信息 |  |
| `task:task:write` | 查看、创建、更新、删除任务 |  |
| `task:tasklist:read` | 查看任务清单 |  |
| `task:tasklist:write` | 查看、创建、更新、删除任务清单 |  |

### vc（4）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `vc:meeting.meetingevent:read` | 获取会议信息 |  |
| `vc:meeting.search:read` | 搜索视频会议 |  |
| `vc:note:read` | 获取智能纪要 |  |
| `vc:record:readonly` | 获取会议录制信息 |  |

### minutes（1）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `minutes:minutes.search:read` | 搜索妙记 |  |

### mail（9）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `mail:event` | 订阅邮箱相关事件 |  |
| `mail:user_mailbox.mail_contact:read` | 查看邮箱联系人 |  |
| `mail:user_mailbox.mail_contact:write` | 查看、创建、更新、删除邮箱联系人 |  |
| `mail:user_mailbox.message.address:read` | 获取邮件内容中地址相关字段 |  |
| `mail:user_mailbox.message.body:read` | 获取邮件正文 |  |
| `mail:user_mailbox.message.subject:read` | 获取邮件主题 |  |
| `mail:user_mailbox.message:modify` | 修改邮件 |  |
| `mail:user_mailbox.message:readonly` | 查询用户邮件 |  |
| `mail:user_mailbox:readonly` | 查询用户的企业邮箱 |  |

### board（3）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `board:whiteboard:node:create` | 创建画板节点 |  |
| `board:whiteboard:node:delete` | 删除画板节点 |  |
| `board:whiteboard:node:read` | 查看画板节点 |  |

### space（5）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `space:document:delete` | 删除云空间文件夹和云文档 |  |
| `space:document:move` | 移动云空间文件夹和云文档 |  |
| `space:document:retrieve` | 获取云空间文件夹下的云文档清单 |  |
| `space:document:shortcut` | 创建云文档的快捷方式 |  |
| `space:folder:create` | 创建云空间文件夹 |  |

### application（1）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `application:application:self_manage` | 管理应用自身资源 | ★ |

### offline_access（1）

| 权限 | 说明 | 平台用 |
|---|---|---|
| `offline_access` | 持续访问已授权的数据 | ★ |

## 两种执行方案

### A. 全量照搬（Echo 一样多）

把上表 160 项全部勾选。适合"平台要能操作飞书里的一切"的定位；
代价是 bot 拿到 `base:record:delete`、`approval:instance:write`、`calendar:calendar:delete` 这类高风险权限，一旦被诱导调用影响面较大。

### B. 精选（推荐）

只勾 ★ 的 ~21 项，覆盖：收发消息、读群成员、发卡片、建文档、授权文档、上传下载文件、读用户邮箱。
其余按需再加——加权限要重新发版，但比一开始给太多安全。

## 控制台步骤

1. [开放平台](https://open.feishu.cn/app) → Friday → **权限管理**
2. 按上面的清单搜索并勾选（搜索框支持按 scope 名搜）
3. **事件与回调** → 回调配置 → 添加 `card.action.trigger` → 订阅方式选「长连接」
4. 事件与回调 → 事件配置 → 添加其余三个事件（可选）
5. **版本管理与发布** → 创建版本 → 发布（管理员审核）

合计权限条目：160
