/**
 * 把 providers.yaml 同步进 DSH 的 profile patch：
 * DSH 需要知道每个接入点的 baseURL / api 类型 / 密钥环境变量 / 模型清单。
 * 生成后模型由 DSH_PROVIDER + DSH_MODEL 两个环境变量选择。
 */
import { writeFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PlatformConfig } from './config.js';

const esc = (v: string) => (/^[\w./:-]+$/.test(v) ? v : JSON.stringify(v));

export function renderPatch(config: PlatformConfig): string {
  const lines: string[] = [];
  const providers = config.providers.filter((p) => p.enabled);
  const fallbackProvider = providers[0]?.id ?? 'gateway';
  const fallbackModel = config.models.find((m) => m.provider === fallbackProvider)?.model ?? '';

  lines.push('# 由 nightboat 根据 providers.yaml 自动生成，手改会被覆盖');
  lines.push('- id: agent-default-model');
  lines.push('  config:');
  lines.push(`    provider: !!js process.env.DSH_PROVIDER ?? '${fallbackProvider}'`);
  lines.push(`    model: !!js process.env.DSH_MODEL ?? '${fallbackModel}'`);
  lines.push('- id: llm-pi-ai');
  lines.push('  config:');
  lines.push('    providers:');

  for (const provider of providers) {
    lines.push(`      ${provider.id}:`);
    lines.push(`        displayName: ${esc(provider.name)}`);
    lines.push(`        api: ${provider.api}`);
    lines.push(`        baseURL: ${esc(provider.baseURL)}`);
    lines.push(`        apiKeyEnv: ${provider.apiKeyEnv}`);
    const models = config.models.filter((m) => m.provider === provider.id);
    if (models.length > 0) {
      lines.push('        models:');
      for (const model of models) {
        lines.push(`          - id: ${esc(model.model)}`);
        lines.push(`            name: ${esc(model.displayName ?? model.id)}`);
        if (model.context) lines.push(`            contextWindow: ${model.context}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

export function syncDshProfile(config: PlatformConfig, dshHome: string | undefined): string | null {
  if (!dshHome) return null;
  const dir = join(dshHome, 'profiles', 'headless');
  if (!existsSync(dir)) return null;
  const target = join(dir, 'cordis.patch.yml');
  try {
    // 备份失败（例如历史文件属主不同）不影响生成
    if (existsSync(target)) {
      try {
        copyFileSync(target, `${target}.bak`);
      } catch {
        /* ignore */
      }
    } else {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(target, renderPatch(config), 'utf8');
    return target;
  } catch {
    return null;
  }
}
