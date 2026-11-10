/**
 * 登录会话落盘（docs/05 §3.9）。
 *
 * 为什么单独一个文件：写会话的是 `demo:login`，读会话的是 `demo:run`，
 * 两边必须用同一份路径规则与校验，否则会出现「登录写了、运行读不到」。
 *
 * 只记 pin，不记密码：密码一旦落盘就是新的泄露面（docs/09 R18）。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 会话文件内容。`verifiedBy` 只有一种取值：登录成功的判据就是登录文案不再命中。 */
export interface SessionFile {
  pin: string;
  netEnv: string;
  loggedInAt: string;
  verifiedBy: 'preflight';
}

/** 会话文件路径：`<sessionDir>/<bundleName>.json`，按包名分文件（多包共存不互相覆盖）。 */
export function sessionPath(sessionDir: string, bundleName: string): string {
  return join(sessionDir, bundleName + '.json');
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * 读会话文件。不存在返回 null（第一次跑、或换人清过）；
 * 存在但内容不合法就报错——坏文件比没有文件更坑，不许静默当成「没登录过」。
 */
export async function readSession(
  sessionDir: string,
  bundleName: string,
): Promise<SessionFile | null> {
  const path = sessionPath(sessionDir, bundleName);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('会话文件不是合法 JSON：' + path + '（删掉它重跑 demo:login）');
  }
  const record = asRecord(raw);
  const pin = record?.pin;
  const netEnv = record?.netEnv;
  const loggedInAt = record?.loggedInAt;
  if (typeof pin !== 'string' || typeof netEnv !== 'string' || typeof loggedInAt !== 'string') {
    throw new Error('会话文件缺字段（需要 pin / netEnv / loggedInAt）：' + path + '（删掉它重跑 demo:login）');
  }
  return { pin, netEnv, loggedInAt, verifiedBy: 'preflight' };
}

/** 写会话文件。目录不存在就建；只写 pin，不写密码。 */
export async function writeSession(
  sessionDir: string,
  bundleName: string,
  record: SessionFile,
): Promise<string> {
  await mkdir(sessionDir, { recursive: true });
  const path = sessionPath(sessionDir, bundleName);
  await writeFile(path, JSON.stringify(record, null, 2), 'utf8');
  return path;
}
