/**
 * 卡片模板（飞书）：渠道自己的渲染层。
 * 平台只给语义化数据，这里决定长什么样。
 */
export interface CardTaskView {
  taskId: number;
  agentName: string;
  agentId: string;
  input: string;
  status: 'received' | 'queued' | 'running' | 'answered' | 'awaiting_approval' | 'failed' | 'done' | 'rejected';
  text?: string;
  model?: string;
  error?: string;
}

const STATUS: Record<CardTaskView['status'], { label: string; color: string; note: string }> = {
  received: { label: '排队中', color: 'blue', note: '已收到，按顺序处理。' },
  queued: { label: '排队中', color: 'blue', note: '并发已满，等待空出槽位。' },
  running: { label: '执行中', color: 'wathet', note: '正在处理，完成后这条卡片会更新。' },
  answered: { label: '已回答', color: 'grey', note: '' },
  awaiting_approval: { label: '待确认', color: 'orange', note: '有产出需要确认。' },
  failed: { label: '失败', color: 'red', note: '' },
  done: { label: '已发布', color: 'green', note: '已发布到目标机。' },
  rejected: { label: '已丢弃', color: 'grey', note: '这次改动已丢弃。' },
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
  if (view.status === 'awaiting_approval' && view.taskId) {
    elements.push(
      { tag: 'hr' },
      {
        tag: 'action',
        actions: [
          { tag: 'button', text: { tag: 'plain_text', content: '发布' }, type: 'primary',
            value: { type: 'task', id: view.taskId, action: 'publish' } },
          { tag: 'button', text: { tag: 'plain_text', content: '查看改动' },
            value: { type: 'task', id: view.taskId, action: 'diff' } },
          { tag: 'button', text: { tag: 'plain_text', content: '丢弃' }, type: 'danger',
            value: { type: 'task', id: view.taskId, action: 'discard' } },
        ],
      },
      { tag: 'note', elements: [{ tag: 'plain_text', content: '发布需要发布审批；丢弃会删除这次的工作区。' }] },
    );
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

export interface ApprovalCardView {
  approvalId: number;
  agentName: string;
  capability: string;
  scope: string;
  subject: string;
  taskInput?: string;
  status?: 'pending' | 'approved' | 'denied';
}

export function approvalCard(view: ApprovalCardView): unknown {
  const status = view.status ?? 'pending';
  const color = status === 'approved' ? 'green' : status === 'denied' ? 'red' : 'orange';
  const title =
    status === 'approved' ? '已批准' : status === 'denied' ? '已拒绝' : '待你审批';

  const elements: unknown[] = [
    {
      tag: 'div',
      fields: [
        { is_short: true, text: { tag: 'lark_md', content: `**Agent**\n${view.agentName}` } },
        { is_short: true, text: { tag: 'lark_md', content: `**申请**\n${view.capability}` } },
        { is_short: true, text: { tag: 'lark_md', content: `**范围**\n${view.scope}` } },
        { is_short: true, text: { tag: 'lark_md', content: `**审批单**\n#${view.approvalId}` } },
      ],
    },
    { tag: 'hr' },
    { tag: 'div', text: { tag: 'lark_md', content: view.subject } },
  ];

  if (view.taskInput) {
    elements.push({ tag: 'div', text: { tag: 'lark_md', content: `**任务**\n${shortInput(view.taskInput, 200)}` } });
  }

  if (status === 'pending') {
    elements.push(
      { tag: 'hr' },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '批准' },
            type: 'primary',
            value: { type: 'approval', id: view.approvalId, decision: 'approve' },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '拒绝' },
            type: 'danger',
            value: { type: 'approval', id: view.approvalId, decision: 'deny' },
          },
        ],
      },
      { tag: 'note', elements: [{ tag: 'plain_text', content: '批准后会给该 Agent 一段限时授权（默认 8 小时）。' }] },
    );
  } else {
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: title }] });
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: color, title: { tag: 'plain_text', content: `权限申请 · ${title}` } },
    elements,
  };
}
