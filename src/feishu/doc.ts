/**
 * 长答案转飞书文档：创建 docx、写入 markdown 转的块、给群开权限。
 */
import type { FeishuClient } from './client.js';

const BASE = 'https://open.feishu.cn/open-apis';

interface Block {
  block_type: number;
  [key: string]: unknown;
}

function textElements(content: string) {
  return [{ text_run: { content } }];
}

/** 极简 markdown → 飞书块 */
export function markdownToBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  let inCode = false;
  let codeLines: string[] = [];

  const flushCode = () => {
    if (codeLines.length === 0) return;
    blocks.push({ block_type: 14, code: { elements: textElements(codeLines.join('\n')), style: { language: 1 } } });
    codeLines = [];
  };

  for (const raw of markdown.split('\n')) {
    const line = raw.trimEnd();
    if (line.trim().startsWith('```')) {
      if (inCode) { flushCode(); inCode = false; } else { inCode = true; }
      continue;
    }
    if (inCode) { codeLines.push(line); continue; }
    if (!line.trim()) continue;

    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1]!.length;
      const type = level === 1 ? 3 : level === 2 ? 4 : 5;
      const key = level === 1 ? 'heading1' : level === 2 ? 'heading2' : 'heading3';
      blocks.push({ block_type: type, [key]: { elements: textElements(h[2]!), style: {} } });
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      blocks.push({ block_type: 12, bullet: { elements: textElements(line.replace(/^[-*]\s+/, '')), style: {} } });
      continue;
    }
    if (/^\d+[.)]\s+/.test(line)) {
      blocks.push({ block_type: 13, ordered: { elements: textElements(line.replace(/^\d+[.)]\s+/, '')), style: {} } });
      continue;
    }
    blocks.push({ block_type: 2, text: { elements: textElements(line), style: {} } });
  }
  flushCode();
  return blocks;
}

export async function createAnswerDoc(
  client: FeishuClient,
  input: { title: string; markdown: string; chatId: string },
): Promise<{ url: string; docId: string } | null> {
  try {
    const token = await client.tenantToken();
    const created = await fetch(`${BASE}/docx/v1/documents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: input.title.slice(0, 100) }),
    });
    const createdBody = (await created.json()) as { data?: { document?: { document_id?: string } } };
    const docId = createdBody.data?.document?.document_id;
    if (!docId) return null;

    const blocks = markdownToBlocks(input.markdown);
    for (let i = 0; i < blocks.length; i += 50) {
      await fetch(
        `${BASE}/docx/v1/documents/${docId}/blocks/${docId}/children?document_revision_id=-1`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ children: blocks.slice(i, i + 50), index: i }),
        },
      );
    }

    await fetch(`${BASE}/drive/v1/permissions/${docId}/members?type=docx`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ member_type: 'openchat', member_id: input.chatId, perm: 'view' }),
    });

    return { url: `https://feishu.cn/docx/${docId}`, docId };
  } catch {
    return null;
  }
}
