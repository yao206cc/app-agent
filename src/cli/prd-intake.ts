/**
 * JoySpace 正文抓取（docs/09 Q10：鉴权不进本项目代码）。
 *
 * 走外部命令：<JOYSPACE_CMD> view <url> -f json
 * 输出形如 [{"field":"title","value":"..."},{"field":"body","value":"..."}]。
 * 浏览器会话与 cookie 由外部命令负责，本项目只消费它的 stdout。
 */
import { execFile } from 'node:child_process';

/** o2 首次启动要起浏览器会话，实测约 30s，给 90s 余量。 */
const DEFAULT_TIMEOUT_MS = 90000;
/** PRD 正文可能很长，默认 1MB 的 stdout 上限会被截断。 */
const MAX_BUFFER = 8 * 1024 * 1024;
const ERROR_SNIPPET = 200;

export interface IntakeOptions {
  /** 命令前缀，来自 .env 的 JOYSPACE_CMD（默认 o2 launch webcli:joyspace） */
  cmd: string;
  timeoutMs?: number;
}

export interface PrdDocument {
  title: string;
  body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function runCommand(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: MAX_BUFFER, encoding: 'utf8' }, (error, stdout) => {
      if (error !== null) {
        const reason = error instanceof Error ? error.message : String(error);
        reject(new Error('命令失败（' + file + ' ' + args.join(' ') + '）：' + reason));
        return;
      }
      resolve(stdout);
    });
  });
}

/**
 * 取一篇 JoySpace 文档的标题与正文。
 * 正文为空一律报错：空正文解析出来的「0 条定点」会被误当成「PRD 没需求」。
 */
export async function fetchJoyspaceDoc(url: string, options: IntakeOptions): Promise<PrdDocument> {
  const prefix = options.cmd.trim().split(/\s+/).filter((part) => part !== '');
  if (prefix.length === 0) {
    throw new Error('JOYSPACE_CMD 为空：请在 .env 里配命令前缀（参考 .env.example）');
  }
  const file = prefix[0];
  const args = [...prefix.slice(1), 'view', url, '-f', 'json'];
  const stdout = await runCommand(file, args, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      'JoySpace 返回的不是合法 JSON（' + reason + '）。前 ' + ERROR_SNIPPET + ' 字符：' + stdout.slice(0, ERROR_SNIPPET),
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error('JoySpace 返回结构不是数组（期望 [{field, value}]）');
  }

  let title = '';
  let body = '';
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    const field = item.field;
    const value = item.value;
    if (typeof field !== 'string' || typeof value !== 'string') continue;
    if (field === 'title') title = value;
    if (field === 'body') body = value;
  }
  if (body.trim() === '') {
    throw new Error('JoySpace 返回里没有 body：可能没登录、没权限，或文档是空的（鉴权由 ' + file + ' 负责）');
  }
  return { title, body };
}
