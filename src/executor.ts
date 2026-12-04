/**
 * 执行器：调用 DeepSeek Harness 的 headless 模式。
 * 平台只依赖它的 CLI 契约：--json 事件流、--session-id 续跑、
 * --permission-mode 沙箱、--add-dir 额外可写目录、DSH_MODEL 换模型。
 */
import { spawn } from 'node:child_process';

export interface ExecutorConfig {
  bin: string;
  home: string;
  apiKey: string;
  baseUrl: string;
  defaultTimeoutMs: number;
}

export interface RunInput {
  cwd: string;
  prompt: string;
  /** 模型注册表里的 route 对应模型字面量，如 deepseek/deepseek-v4-flash */
  model: string;
  permissionMode: 'read-only' | 'workspace-write';
  addDirs?: string[];
  sessionId?: string | null;
  timeoutMs?: number;
  onLog?: (line: string) => void;
  onSession?: (sessionId: string) => void;
  /** 额外环境变量（如 NIGHTBOAT_DEPTH） */
  extraEnv?: Record<string, string>;
}

export interface RunResult {
  ok: boolean;
  text: string;
  sessionId: string | null;
  exitCode: number;
  timedOut: boolean;
  stderr: string;
}

/** 从最终输出里解析「需要用户确认」的协议块 */
export function parseAsk(text: string): { question: string; options: string[] } | null {
  const idx = text.indexOf('[[ASK]]');
  if (idx < 0) return null;
  const lines = text
    .slice(idx + '[[ASK]]'.length)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const question = (lines.find((l) => /^问题[：:]/.test(l)) ?? lines[0] ?? '').replace(/^问题[：:]\s*/, '');
  const optionLine = lines.find((l) => /^选项[：:]/.test(l)) ?? '';
  const options = optionLine
    .replace(/^选项[：:]\s*/, '')
    .split(/[|｜]/)
    .map((o) => o.trim())
    .filter(Boolean)
    .slice(0, 4);
  if (!question || options.length < 2) return null;
  return { question: question.slice(0, 200), options: options.map((o) => o.slice(0, 30)) };
}

/** 从最终输出里解析「请求换模型」的指令 */
export function parseUseModel(text: string): string | null {
  const match = /\[\[USE_MODEL\s+([\w./-]+)\]\]/.exec(text);
  return match?.[1] ?? null;
}

export function runAgentTask(cfg: ExecutorConfig, input: RunInput): Promise<RunResult> {
  return new Promise((resolve) => {
    const args = [
      'headless',
      '--json',
      '--permission-mode',
      input.permissionMode,
      '--approval-policy',
      'never',
      ...(input.sessionId ? ['--session-id', input.sessionId] : []),
      ...(input.addDirs ?? []).flatMap((dir) => ['--add-dir', dir]),
      input.prompt,
    ];

    const child = spawn(cfg.bin, args, {
      cwd: input.cwd,
      env: {
        ...process.env,
        DSH_HOME: cfg.home,
        DEEPSEEK_API_KEY: cfg.apiKey,
        DEEPSEEK_BASE_URL: cfg.baseUrl,
        DSH_MODEL: input.model,
        ...(input.extraEnv ?? {}),
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
    });

    let stdout = '';
    let stderr = '';
    let parseBuffer = '';
    let sessionId: string | null = input.sessionId ?? null;
    let reported = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, input.timeoutMs ?? cfg.defaultTimeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      if (!input.onSession) return;
      parseBuffer += text;
      let nl = parseBuffer.indexOf('\n');
      while (nl >= 0) {
        const line = parseBuffer.slice(0, nl).trim();
        parseBuffer = parseBuffer.slice(nl + 1);
        if (line.startsWith('{')) {
          try {
            const event = JSON.parse(line) as { sessionId?: string };
            if (event.sessionId && !reported) {
              reported = true;
              sessionId = event.sessionId;
              input.onSession(event.sessionId);
            }
          } catch {
            /* 非 JSON 行忽略 */
          }
        }
        nl = parseBuffer.indexOf('\n');
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      for (const line of text.split('\n')) {
        if (line.trim()) input.onLog?.(line.trim().slice(0, 200));
      }
    });

    const finish = (exitCode: number) => {
      clearTimeout(timer);
      let finalText = '';
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const event = JSON.parse(trimmed) as { type?: string; sessionId?: string; text?: string };
          if (event.sessionId) sessionId = event.sessionId;
          if (event.type === 'final' && typeof event.text === 'string') finalText = event.text;
        } catch {
          /* ignore */
        }
      }
      const text = finalText.trim() || stdout.trim();
      resolve({ ok: !timedOut && exitCode === 0 && text.length > 0, text, sessionId, exitCode, timedOut, stderr });
    };

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, text: '', sessionId, exitCode: 127, timedOut: false, stderr: String(err) });
    });
    child.on('close', (code) => finish(code ?? 1));
  });
}
