/**
 * 卡片模板（飞书）：渠道自己的渲染层。
 * 平台只给语义化数据，这里决定长什么样。
 */
export interface CardTaskView {
  taskId: number;
  agentName: string;
  agentId: string;
  input: string;
  status: 'received' | 'running' | 'answered' | 'awaiting_approval' | 'failed';
  text?: string;
  model?: string;
  error?: string;
}

const STATUS: Record<CardTaskView['status'], { label: string; color: string; note: string }> = {
  received: { label: '排队中', color: 'blue', note: '已收到，按顺序处理。' },
  running: { label: '执行中', color: 'wathet', note: '正在处理，完成后这条卡片会更新。' },
  answered: { label: '已回答', color: 'grey', note: '' },
  awaiting_approval: { label: '待确认', color: 'orange', note: '有产出需要确认。' },
  failed: { label: '失败', color: 'red', note: '' },
};

function shortInput(text: string, limit = 300): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function taskCard(view: CardTaskView): unknown {
  const status = STATUS[view.status];
  const elements: unknown[] = [
    {
      tag: 'div',
      fields: [
        { is_short: true, text: { tag: 'lark_md', content: `**Agent**\n${view.agentName}` } },
        { is_short: true, text: { tag: 'lark_md', content: `**状态**\n${status.label}` } },
      ],
    },
    { tag: 'hr' },
    { tag: 'div', text: { tag: 'lark_md', content: shortInput(view.input) } },
  ];

  if (view.text) {
    elements.push({ tag: 'hr' }, { tag: 'div', text: { tag: 'lark_md', content: view.text.slice(0, 3500) } });
  }
  if (view.error) {
    elements.push({ tag: 'hr' }, { tag: 'div', text: { tag: 'lark_md', content: `**失败原因**\n${view.error.slice(0, 500)}` } });
  }
  if (status.note) {
    elements.push({ tag: 'hr' }, { tag: 'note', elements: [{ tag: 'plain_text', content: status.note }] });
  }
  if (view.model) {
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: `模型：${view.model}` }] });
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: status.color,
      title: { tag: 'plain_text', content: `${view.agentName} · ${status.label}` },
    },
    elements,
  };
}
