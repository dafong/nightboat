/**
 * 飞书客户端：tenant token 缓存、发消息、更新卡片。
 * 只做渠道该做的事，不掺业务。
 */
const BASE = 'https://open.feishu.cn/open-apis';

export interface FeishuCredential {
  appId: string;
  appSecret: string;
}

export class FeishuClient {
  private tokenCache: { token: string; expiresAt: number } | null = null;
  private botCache: { openId: string; name: string } | null = null;

  constructor(private readonly cred: FeishuCredential) {}

  async tenantToken(): Promise<string> {
    if (this.tokenCache && this.tokenCache.expiresAt > Date.now() + 60_000) return this.tokenCache.token;
    const res = await fetch(`${BASE}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: this.cred.appId, app_secret: this.cred.appSecret }),
    });
    const body = (await res.json()) as { tenant_access_token?: string; expire?: number; msg?: string };
    if (!body.tenant_access_token) throw new Error(`获取 tenant token 失败: ${body.msg ?? res.status}`);
    this.tokenCache = { token: body.tenant_access_token, expiresAt: Date.now() + (body.expire ?? 7200) * 1000 };
    return body.tenant_access_token;
  }

  async botInfo(): Promise<{ openId: string; name: string }> {
    if (this.botCache) return this.botCache;
    const token = await this.tenantToken();
    const res = await fetch(`${BASE}/bot/v3/info`, { headers: { authorization: `Bearer ${token}` } });
    const body = (await res.json()) as { bot?: { open_id?: string; app_name?: string } };
    const openId = body.bot?.open_id;
    if (!openId) throw new Error('获取机器人信息失败');
    this.botCache = { openId, name: body.bot?.app_name ?? 'bot' };
    return this.botCache;
  }

  async reply(messageId: string, msgType: 'text' | 'interactive', content: unknown): Promise<string | null> {
    const token = await this.tenantToken();
    const res = await fetch(`${BASE}/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ msg_type: msgType, content: JSON.stringify(content) }),
    });
    const body = (await res.json()) as { data?: { message_id?: string }; msg?: string };
    if (!body.data?.message_id) throw new Error(`回复失败: ${body.msg ?? res.status}`);
    return body.data.message_id;
  }

  async patchCard(messageId: string, card: unknown): Promise<void> {
    const token = await this.tenantToken();
    await fetch(`${BASE}/im/v1/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ content: JSON.stringify(card) }),
    });
  }

  async sendCard(chatId: string, card: unknown): Promise<string | null> {
    const token = await this.tenantToken();
    const res = await fetch(`${BASE}/im/v1/messages?receive_id_type=chat_id`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) }),
    });
    const body = (await res.json()) as { data?: { message_id?: string } };
    return body.data?.message_id ?? null;
  }

  async sendText(chatId: string, text: string): Promise<void> {
    const token = await this.tenantToken();
    await fetch(`${BASE}/im/v1/messages?receive_id_type=chat_id`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) }),
    });
  }
}
