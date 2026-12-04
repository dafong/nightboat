/**
 * 飞书渠道适配器：长连接收消息 → 绑定解析 → 建任务 → 回卡片。
 * 平台不认识飞书的细节，这里负责把事件归一化，再交给 runtime。
 */
import * as Lark from '@larksuiteoapi/node-sdk';
import type { Registry } from '../registry.js';
import type { Runtime } from '../runtime.js';
import type { Store, TaskRow } from '../store.js';
import { approvalCard, taskCard, type CardTaskView } from './cards.js';
import { decideApproval } from '../approval.js';
import { publishTask, requestDeployApproval } from '../publish.js';
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { createAnswerDoc } from './doc.js';
import { FeishuClient } from './client.js';

export type LogFn = (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;

export interface GatewayDeps {
  appId: string;
  appSecret: string;
  registry: Registry;
  runtime: Runtime;
  store: Store;
  log: LogFn;
  /** 审批结果回写流程（可选） */
  onApprovalDecided?: (approvalId: number, approved: boolean) => Promise<void>;
}

interface IncomingMessage {
  messageId: string;
  chatId: string;
  senderOpenId: string | null;
  text: string;
  mentioned: boolean;
  isBot: boolean;
}

function extractText(message: {
  message_type?: string;
  content?: string;
}): string {
  try {
    const body = JSON.parse(message.content ?? '{}') as {
      text?: string;
      title?: string;
      content?: unknown[];
    };
    if (message.message_type === 'text' && typeof body.text === 'string') {
      return body.text.replace(/@_user_\d+/g, ' ').replace(/\s+/g, ' ').trim();
    }
    if (message.message_type === 'post') {
      const parts: string[] = [];
      if (body.title) parts.push(String(body.title));
      for (const paragraph of body.content ?? []) {
        if (!Array.isArray(paragraph)) continue;
        const line = paragraph
          .map((el) => (el as { tag?: string; text?: string }).text ?? '')
          .join('')
          .trim();
        if (line) parts.push(line);
      }
      return parts.join('\n').trim();
    }
    if (message.message_type === 'image') return '[图片消息]';
    return `[${message.message_type ?? '未知'}消息]`;
  } catch {
    return '';
  }
}

export interface GatewayHandle {
  stop: () => void;
  /** 按任务最新状态刷新它那张卡片（供控制台等外部改动后调用） */
  refreshTaskCard: (task: TaskRow) => Promise<void>;
  onApprovalNeeded: (approval: {
    id: number;
    agent_id: string;
    capability: string;
    scope: string;
    subject: string;
    task_id: number | null;
    channel_key: string | null;
  }) => Promise<string | null>;
}

export async function startFeishuGateway(deps: GatewayDeps): Promise<GatewayHandle> {
  const client = new FeishuClient({ appId: deps.appId, appSecret: deps.appSecret });
  const bot = await client.botInfo();
  deps.log('info', '渠道启动', { appId: deps.appId, bot: bot.name, openId: bot.openId });

  /** 任务 id → 卡片消息 id，用于原地更新 */
  const cardByTask = new Map<number, string>();
  /** 并发由 runtime 按 agent.policy.concurrency 控制，这里不再串行 */

  /** 审批：渲染卡片发到群里，返回卡片消息 id */
  const onApprovalNeeded = async (approval: {
    id: number;
    agent_id: string;
    capability: string;
    scope: string;
    subject: string;
    task_id: number | null;
    channel_key: string | null;
  }): Promise<string | null> => {
    const chatId = (approval.channel_key ?? '').split(':').pop() ?? '';
    if (!chatId) return null;
    const task = approval.task_id ? await deps.store.getTask(approval.task_id) : null;
    const card = approvalCard({
      approvalId: approval.id,
      agentName: deps.registry.agent(approval.agent_id)?.name ?? approval.agent_id,
      capability: approval.capability,
      scope: approval.scope,
      subject: approval.subject,
      taskInput: task?.input,
    });
    return client.sendCard(chatId, card).catch(() => null);
  };

  const runTask = async (input: IncomingMessage, agentId: string) => {
    const view: CardTaskView = {
      taskId: 0,
      agentId,
      agentName: deps.registry.agent(agentId)?.name ?? agentId,
      input: input.text,
      status: 'received',
    };

    const cardId = await client.reply(input.messageId, 'interactive', taskCard(view)).catch((err) => {
      deps.log('warn', '回执卡片发送失败', { error: String(err) });
      return null;
    });

    try {
      const outcome = await deps.runtime.run({
        agentId,
        prompt: input.text,
        channel: 'feishu',
        channelKey: `${deps.appId}:${input.chatId}`,
        sourceKey: input.messageId,
        onTask: (task: TaskRow) => {
          view.taskId = task.id;
          if (cardId) {
            cardByTask.set(task.id, cardId);
            void deps.store.updateTask(task.id, { card_message_id: cardId }).catch(() => {});
          }
        },
      });

      view.status = outcome.status;
      view.text = outcome.text;
      view.model = outcome.modelUsed;

      // 长答案转文档（需要 doc 能力）
      const agent = deps.registry.agent(agentId);
      const answer = agent?.answer;
      const threshold = answer?.docThreshold ?? 3000;
      if (agent?.capabilities.doc && outcome.text.length > threshold) {
        const title = outcome.text.split('\n')[0]!.replace(/^#+\s*/, '').slice(0, 60) || '回答';
        const doc = await createAnswerDoc(client, { title, markdown: outcome.text, chatId: input.chatId });
        if (doc) {
          view.text = `${outcome.text.slice(0, 500).trim()}\n\n…完整内容见文档：${doc.url}`;
        }
      }
      if (outcome.status === 'failed') view.error = '执行失败，详见日志';
    } catch (err) {
      view.status = 'failed';
      view.error = err instanceof Error ? err.message : String(err);
    }

    const target = cardByTask.get(view.taskId) ?? cardId;
    if (target) await client.patchCard(target, taskCard(view)).catch(() => {});
  };

  const onMessage = async (data: {
    message: { message_id: string; chat_id: string; chat_type?: string; message_type?: string; content?: string; mentions?: Array<{ id?: string | { open_id?: string } }> };
    sender?: { sender_id?: { open_id?: string }; sender_type?: string };
  }) => {
    const message = data.message;
    const chatId = message.chat_id;
    const binding = deps.registry.resolveBinding('feishu', { appId: deps.appId, chatId });

    if (!binding) {
      await client.sendText(chatId, `这个群还没有绑定 Agent。\n群 chat_id：${chatId}\n把它写进 config/bindings.yaml 就能用。`).catch(() => {});
      deps.log('warn', '未绑定的群', { appId: deps.appId, chatId });
      return;
    }

    const mentioned = (message.mentions ?? []).some((m) =>
      typeof m.id === 'string' ? m.id === bot.openId : m.id?.open_id === bot.openId,
    );
    if (!mentioned) return;

    const isBot = (data.sender?.sender_type ?? 'user') !== 'user' || Boolean(data.sender?.sender_id?.open_id?.startsWith('cli_'));
    if (isBot) return;

    const text = extractText(message);
    if (!text) return;

    const input: IncomingMessage = {
      messageId: message.message_id,
      chatId,
      senderOpenId: data.sender?.sender_id?.open_id ?? null,
      text,
      mentioned,
      isBot,
    };

    const duplicated = await deps.store.findBySource('feishu', `${deps.appId}:${chatId}`, message.message_id);
    if (duplicated) return;

    input.text = text;

    deps.log('info', '收到需求', { agent: binding.agentId, chatId, text: text.slice(0, 60) });
    void runTask(input, binding.agentId).catch((err) => {
      deps.log('error', '任务执行异常', { error: String(err) });
    });
  };

  const refreshTaskCard = async (task: TaskRow): Promise<void> => {
    const cardId = task.card_message_id ?? cardByTask.get(task.id);
    if (!cardId) return;
    const agent = deps.registry.agent(task.agent_id);
    const view: CardTaskView = {
      taskId: task.id,
      agentId: task.agent_id,
      agentName: agent?.name ?? task.agent_id,
      input: task.input,
      status: (task.status as CardTaskView['status']) ?? 'answered',
      text: task.summary ?? undefined,
      model: task.model_used ?? undefined,
      error: task.error ?? undefined,
    };
    await client.patchCard(cardId, taskCard(view)).catch(() => {});
  };

  /** 审批卡片点击 */
  const onCardAction = async (data: {
    action?: { value?: { type?: string; id?: number; decision?: string } };
    operator?: { open_id?: string };
  }) => {
    const value = data.action?.value as { type?: string; id?: number; decision?: string; action?: string } | undefined;

    // 任务卡片上的操作：发布 / 查看改动 / 丢弃
    if (value?.type === 'task' && value.id) {
      const task = await deps.store.getTask(value.id);
      if (!task) return { toast: { type: 'warning', content: '任务不存在' } };
      const agent = deps.registry.agent(task.agent_id);
      if (!agent) return { toast: { type: 'warning', content: 'Agent 不存在' } };
      const chatId = (task.channel_key ?? '').split(':').pop() ?? '';

      // 已结束的任务不再接受发布/丢弃，避免重复执行
      if ((value.action === 'publish' || value.action === 'discard') && task.status !== 'awaiting_approval') {
        // 顺手把卡片刷成真实状态，避免卡片停在「待确认」而任务早已结束
        await refreshTaskCard(task);
        return { toast: { type: 'warning', content: `任务已是「${task.status}」，无需再次操作` } };
      }

      if (value.action === 'publish') {
        const approval = await requestDeployApproval(
          { store: deps.store, registry: deps.registry, log: deps.log, onApprovalNeeded },
          task,
          agent,
        );
        if (approval) return { toast: { type: 'info', content: `已发起发布审批 #${approval.id}，请先批准` } };

        // 发布耗时长，先回执，后台执行
        void (async () => {
          try {
            const result = await publishTask(
              { store: deps.store, registry: deps.registry, runtime: deps.runtime, log: deps.log },
              task,
            );
            await refreshTaskCard((await deps.store.getTask(task.id)) ?? task);
            if (chatId) await client.sendText(chatId, `【发布】${result.message}`).catch(() => {});
          } catch (err) {
            deps.log('error', '卡片发布失败', { taskId: task.id, error: String(err) });
            if (chatId) await client.sendText(chatId, `【发布】失败：${String(err).slice(0, 200)}`).catch(() => {});
          }
        })();
        return { toast: { type: 'info', content: '发布已开始，完成后会回消息' } };
      }

      if (value.action === 'discard') {
        if (task.workspace) await rm(task.workspace, { recursive: true, force: true }).catch(() => {});
        await deps.store.updateTask(task.id, { status: 'rejected', error: '已丢弃' });
        await refreshTaskCard((await deps.store.getTask(task.id)) ?? task);
        if (chatId) await client.sendText(chatId, `已丢弃任务 #${task.id} 的改动`).catch(() => {});
        return { toast: { type: 'success', content: '已丢弃' } };
      }

      if (value.action === 'diff') {
        const out = await new Promise<string>((resolve) => {
          if (!task.workspace) return resolve('没有工作区');
          const child = spawn('git', ['diff', '--stat', 'HEAD'], { cwd: task.workspace });
          let text = '';
          child.stdout.on('data', (b: Buffer) => (text += b.toString()));
          child.stderr.on('data', (b: Buffer) => (text += b.toString()));
          child.on('error', () => resolve('git 不可用'));
          child.on('close', () => resolve(text.trim() || '没有改动'));
        });
        if (chatId) await client.sendText(chatId, `任务 #${task.id} 的改动：\n${out.slice(0, 1500)}`).catch(() => {});
        return { toast: { type: 'success', content: '已发送改动摘要' } };
      }

      return { toast: { type: 'info', content: '未知操作' } };
    }

    if (value?.type !== 'approval' || !value.id) return { toast: { type: 'info', content: '未知操作' } };

    const result = await decideApproval(
      { store: deps.store, log: deps.log },
      { approvalId: value.id, approve: value.decision === 'approve', by: data.operator?.open_id ?? 'unknown' },
    );
    if (!result.ok) return { toast: { type: 'warning', content: result.reason ?? '处理失败' } };

    const approval = result.approval;
    const approved = value.decision === 'approve';

    // 慢操作放后台：工作流推进、发布、卡片刷新
    void (async () => {
      try {
        await deps.onApprovalDecided?.(value.id!, approved).catch(() => {});

        if (approval?.status === 'approved' && approval.capability === 'deploy' && approval.task_id) {
          const task = await deps.store.getTask(approval.task_id);
          if (task) {
            const publishResult = await publishTask(
              { store: deps.store, registry: deps.registry, runtime: deps.runtime, log: deps.log },
              task,
            );
            await refreshTaskCard((await deps.store.getTask(task.id)) ?? task);
            const chatId = (task.channel_key ?? '').split(':').pop() ?? '';
            if (chatId) await client.sendText(chatId, `【发布】${publishResult.message}`).catch(() => {});
          }
        }

        if (approval?.card_message_id) {
          const task = approval.task_id ? await deps.store.getTask(approval.task_id) : null;
          await client
            .patchCard(
              approval.card_message_id,
              approvalCard({
                approvalId: approval.id,
                agentName: deps.registry.agent(approval.agent_id)?.name ?? approval.agent_id,
                capability: approval.capability,
                scope: approval.scope,
                subject: approval.subject,
                taskInput: task?.input,
                status: approval.status === 'approved' ? 'approved' : 'denied',
              }),
            )
            .catch(() => {});
        }
      } catch (err) {
        deps.log('error', '审批后续处理失败', { approvalId: value.id, error: String(err) });
      }
    })();

    return { toast: { type: 'success', content: approval?.status === 'approved' ? '已批准' : '已拒绝' } };
  };

  const wsClient = new Lark.WSClient({
    appId: deps.appId,
    appSecret: deps.appSecret,
    loggerLevel: Lark.LoggerLevel.info,
    autoReconnect: true,
    handshakeTimeoutMs: 30_000,
    wsConfig: { pingTimeout: 15 },
    onReady: () => deps.log('info', '长连接就绪'),
    onReconnecting: () => deps.log('warn', '长连接断开，重连中'),
    onReconnected: () => deps.log('info', '长连接已恢复'),
    onError: (err) => deps.log('error', '长连接放弃', { error: String(err) }),
  });

  const dispatcher = new Lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data: Parameters<typeof onMessage>[0]) => {
      await onMessage(data);
    },
    // 长连接下卡片回调与事件走同一个 dispatcher（实测有效）
    'card.action.trigger': async (data: Parameters<typeof onCardAction>[0]) => onCardAction(data),
  });

  await wsClient.start({ eventDispatcher: dispatcher });
  deps.log('info', '渠道就绪');

  return {
    stop: () => {
      wsClient.close({ force: true });
    },
    onApprovalNeeded,
    refreshTaskCard,
  };
}
