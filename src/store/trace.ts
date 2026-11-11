/**
 * 运行日志落盘（docs/05 §3.10）。
 *
 * 为什么用同步追加：事件来自 inference / runner 的同步回调，异步写会丢顺序、
 * 甚至进程退出时丢尾巴。一行几百字节，阻塞可以忽略。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TraceDraft, TraceEvent } from '../contracts/index.js';

export class TraceWriter {
  private seq = 0;

  constructor(readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.seq = lastSeq(filePath);
  }

  /** 追加一条事件，返回补全 ts / seq 后的完整事件（便于调用方直接打印）。 */
  write(draft: TraceDraft): TraceEvent {
    this.seq += 1;
    const event: TraceEvent = { ts: new Date().toISOString(), seq: this.seq, ...draft };
    appendFileSync(this.filePath, JSON.stringify(event) + '\n', 'utf8');
    return event;
  }
}

/** 续写已有 trace：demo:judge 会在 demo:run 之后追加，seq 必须接着上次的走。 */
function lastSeq(filePath: string): number {
  if (!existsSync(filePath)) return 0;
  const text = readFileSync(filePath, 'utf8').trimEnd();
  if (text === '') return 0;
  const lines = text.split('\n');
  const last = lines[lines.length - 1];
  try {
    const parsed: unknown = JSON.parse(last);
    if (typeof parsed !== 'object' || parsed === null) return 0;
    const record = parsed as Record<string, unknown>;
    return typeof record.seq === 'number' ? record.seq : 0;
  } catch {
    return 0;
  }
}
