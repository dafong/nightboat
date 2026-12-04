/**
 * 能力目录：每种能力声明自己是什么、接受哪些参数。
 * 参数值填在身份上；敏感值只写环境变量名（secret 类型）。
 */
export interface ParamSpec {
  type: 'string' | 'secret' | 'enum' | 'number';
  label: string;
  /** 长字段：表单里占整行 */
  wide?: boolean;
  required?: boolean;
  default?: string | number;
  values?: string[];
  placeholder?: string;
  hint?: string;
}

export interface CapabilitySpec {
  name: string;
  desc: string;
  params: Record<string, ParamSpec>;
}

export const CAPABILITY_SPECS: Record<string, CapabilitySpec> = {
  repo: {
    name: '仓库',
    desc: '把代码检出到 agent 所在机器，可读可写',
    params: {
      url: { type: 'string', required: true, wide: true, label: '仓库地址', placeholder: 'ssh://git@host/path.git 或 https://…' },
      mode: { type: 'enum', label: '读写', values: ['read', 'write'], default: 'write' },
      sparse: { type: 'string', label: '稀疏目录', placeholder: '只在只读时使用，如 ReversedGames/.../v0.0.787' },
      credential: { type: 'secret', wide: true, label: '凭据环境变量', placeholder: '如 GIT_TOKEN（留空则用机器上的 SSH key）' },
    },
  },
  deploy: {
    name: '发布',
    desc: '构建、打包，在本机或远端执行部署脚本',
    params: {
      script: { type: 'string', required: true, wide: true, label: '部署脚本', placeholder: '/opt/cloth-manager/bin/deploy.sh' },
      build: { type: 'string', wide: true, label: '构建命令', placeholder: 'pnpm install --frozen-lockfile && pnpm build' },
      target: { type: 'string', wide: true, label: '目标机', placeholder: '留空=本机；远端写 user@host' },
      uploadDir: { type: 'string', label: '远端上传目录', default: '/tmp' },
    },
  },
  memory: { name: '记忆', desc: '跨任务的笔记与检索', params: {} },
  messaging: { name: '协作', desc: '向其他 Agent 求助', params: {} },
  doc: { name: '文档', desc: '长答案转飞书文档并授权给群', params: {} },
  self: { name: '自我配置', desc: '改自己的回答方式、追加提示词、记笔记（受 owner 约束）', params: {} },
  permission: { name: '审批', desc: '发起与审批权限申请', params: {} },
  workflow: { name: '流程', desc: '启动与推进固定流程', params: {} },
  knowledge: { name: '知识', desc: '检索外部知识库', params: {} },
};
