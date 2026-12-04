/**
 * 飞书渠道适配器：长连接收消息 → 绑定解析 → 建任务 → 回卡片。
 * 平台不认识飞书的细节，这里负责把事件归一化，再交给 runtime。
 */
import * as Lark from '@larksuiteoapi/node-sdk';
import type { Registry } from '../registry.js';
import type { Runtime } from '../runtime.js';
import type { Store, TaskRow } from '../store.js';
import { taskCard, type CardTaskView } from './cards.js';
import { FeishuClient } from './client.js';

export type LogFn = (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;

export interface GatewayDeps {
  appId: string;
  appSecret: string;
  registry: Registry;
  runtime: Runtime;
  store: Store;
  log: LogFn;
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

export async function startFeishuGateway(deps: GatewayDeps): Promise<{ stop: () => void }> {
  const client = new FeishuClient({ appId: deps.appId, appSecret: deps.appSecret });
  const bot = await client.botInfo();
  deps.log('info', '渠道启动', { appId: deps.appId, bot: bot.name, openId: bot.openId });

  /** 任务 id → 卡片消息 id，用于原地更新 */
  const cardByTask = new Map<number, string>();
  /** 串行执行，避免并发抢模型额度 */
  let chain: Promise<void> = Promise.resolve();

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
          if (cardId) cardByTask.set(task.id, cardId);
        },
      });

      view.status = outcome.status === 'answered' ? 'answered' : outcome.status;
      view.text = outcome.text;
      view.model = outcome.modelUsed;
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

    deps.log('info', '收到需求', { agent: binding.agentId, chatId, text: text.slice(0, 60) });
    chain = chain.then(() => runTask(input, binding.agentId)).catch((err) => {
      deps.log('error', '任务执行异常', { error: String(err) });
    });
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
  });

  await wsClient.start({ eventDispatcher: dispatcher });
  deps.log('info', '渠道就绪');

  return {
    stop: () => {
      wsClient.close({ force: true });
    },
  };
}
