/**
 * 模型对话的控制台打印 + trace 落盘（docs/05 §3.10）。
 *
 * 放在 cli 而不是 inference：打印策略（off / summary / full）是入口层的选择，
 * inference 只负责发事件（docs/04 §4.1）。
 */
import { createHash } from 'node:crypto';
import type { LlmTraceLevel } from '../config/index.js';
import type { InferenceCallEvent } from '../inference/index.js';
import { logger } from '../logger/index.js';
import type { TraceWriter } from '../store/index.js';

/** summary 模式每条内容最多打多少字：够判断「模型在想什么」，又不至于刷屏。 */
const SUMMARY_CHARS = 200;
/** full 模式每个块最多打多少行：元素清单再长也不至于把终端刷爆。 */
const FULL_MAX_LINES = 80;

export interface LlmTraceOptions {
  level: LlmTraceLevel;
  /** 当前步号：闭包读取，循环里步号会变 */
  currentStep?: () => number | undefined;
}

export interface LlmTracer {
  /** 传给 createInference 的 onCall */
  onCall: (event: InferenceCallEvent) => void;
  /** run 建好之后再接上 trace：在此之前只打控制台，不丢内容 */
  attach: (trace: TraceWriter) => void;
}

interface PromptSummary {
  chars: number;
  images: number;
  hash: string;
  system: string;
  user: string;
}

function summarize(messages: InferenceCallEvent['messages']): PromptSummary {
  const parts: string[] = [];
  let chars = 0;
  let images = 0;
  let system = '';
  let user = '';
  for (const message of messages) {
    if (typeof message.content === 'string') {
      chars += message.content.length;
      parts.push(message.role + ':' + message.content);
      if (message.role === 'system') system += message.content;
      else user += message.content;
      continue;
    }
    for (const part of message.content) {
      if (part.type === 'text') {
        chars += part.text.length;
        parts.push(message.role + ':' + part.text);
        if (message.role === 'system') system += part.text;
        else user += part.text;
      } else {
        images += 1;
        parts.push(message.role + ':[image]');
      }
    }
  }
  // 图片不参与 hash：base64 会让 hash 每次都不一样，且对「同一份 prompt」没有区分价值
  const hash = createHash('sha256').update(parts.join('\n')).digest('hex');
  return { chars, images, hash, system, user };
}

function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit) + '…' : flat;
}

function logBlock(prefix: string, text: string): void {
  const lines = text.split('\n');
  const shown = lines.slice(0, FULL_MAX_LINES);
  for (const line of shown) logger.info(prefix + line);
  if (lines.length > shown.length) {
    logger.info(prefix + '…（还有 ' + (lines.length - shown.length) + ' 行，见 trace.jsonl）');
  }
}

/** 造一个 onCall：控制台按 level 打印，trace 按 level 落盘。 */
export function createLlmTrace(options: LlmTraceOptions): LlmTracer {
  let trace: TraceWriter | undefined;
  const onCall = (event: InferenceCallEvent): void => {
    const step = options.currentStep?.();
    const stepField = step === undefined ? {} : { step };
    // 控制台也带上步号：用户要能一眼对上「第几步 → 发了什么 / 回了什么」
    const stepLabel = step === undefined ? '' : '第 ' + step + ' 步 · ';
    if (event.phase === 'request') {
      const summary = summarize(event.messages);
      trace?.write({
        kind: 'llm.request',
        ...stepField,
        model: event.model,
        promptHash: summary.hash,
        promptChars: summary.chars,
        images: summary.images,
        ...(options.level === 'full' ? { system: summary.system, user: summary.user } : {}),
      });
      if (options.level === 'off') return;
      logger.info(
        '[LLM 请求] ' +
          stepLabel +
          event.model +
          ' · ' +
          summary.chars +
          ' 字符 · ' +
          summary.images +
          ' 张图 · hash ' +
          summary.hash.slice(0, 8),
      );
      if (options.level === 'full') {
        logBlock('[LLM system] ', summary.system);
        logBlock('[LLM user] ', summary.user);
        return;
      }
      // summary 也要能看到「指令」：只打前 200 字，够判断这一步在让模型干什么
      logger.info('[LLM 指令] ' + oneLine(summary.user, SUMMARY_CHARS));
      return;
    }

    if (event.phase === 'error') {
      trace?.write({
        kind: 'llm.error',
        ...stepField,
        model: event.model,
        ms: event.ms ?? 0,
        error: event.error ?? '未知错误',
      });
      logger.error('[LLM 失败] ' + stepLabel + (event.error ?? '未知错误'));
      return;
    }

    const text = event.text ?? '';
    const reasoning = event.reasoning ?? '';
    trace?.write({
      kind: 'llm.response',
      ...stepField,
      model: event.model,
      ms: event.ms ?? 0,
      ...(event.usage === undefined ? {} : { tokens: event.usage.totalTokens }),
      responseChars: text.length,
      reasoningChars: reasoning.length,
      ...(options.level === 'full' ? { response: text, reasoning } : {}),
    });
    if (options.level === 'off') return;
    logger.info(
      '[LLM 回复] ' +
        stepLabel +
        (event.ms ?? 0) +
        'ms' +
        (event.usage === undefined ? '' : ' · ' + event.usage.totalTokens + ' tokens') +
        ' · ' +
        text.length +
        ' 字符',
    );
    if (options.level === 'full') {
      logBlock('[LLM 回复] ', text);
      if (reasoning !== '') logBlock('[LLM 思考] ', reasoning);
      return;
    }
    logger.info('[LLM 回复] ' + oneLine(text, SUMMARY_CHARS));
    if (reasoning !== '') logger.info('[LLM 思考] ' + oneLine(reasoning, SUMMARY_CHARS));
  };
  return {
    onCall,
    attach: (writer: TraceWriter): void => {
      trace = writer;
    },
  };
}
