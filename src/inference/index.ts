/**
 * 模型调用客户端（docs/04 §4.1 支撑模块）。
 *
 * 职责只有一件：把 messages 发给 OpenAI 兼容接口，返回文本。
 * 不读 env（配置由 cli 从 src/config 取出后注入），不认识业务。
 * AI 只允许出现在 perception / target / judge 三处（docs/04 §七），本包只是它们的工具。
 */
import OpenAI from 'openai';
import type { ModelConfig } from '../config/index.js';
import { logger } from '../logger/index.js';

/** 一条对话消息。只保留三家兼容接口都支持的三种角色。 */
/**
 * 多模态内容片段。
 *
 * 只有 `user` 消息允许数组：`system` / `assistant` 在 OpenAI 兼容协议里只收纯文本，
 * 传数组会被服务端拒绝，所以在 `toSdkMessage` 里直接报错，不静默降级。
 */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: Buffer };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
}

export interface CompleteOptions {
  /** 默认 0：定点解析要可复现，不允许发散 */
  temperature?: number;
  maxTokens?: number;
  /** 单次调用超时；不给就用 SDK 默认（视觉判卷要设，避免一条断言拖死整轮） */
  timeoutMs?: number;
}

/** 一次调用的用量。服务端不返回 usage 时整个对象不存在，不填 0 冒充。 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface CompletionResult {
  text: string;
  usage?: TokenUsage;
}

export interface InferenceClient {
  complete(messages: ChatMessage[], options?: CompleteOptions): Promise<string>;
  /**
   * 需要记账时用这个（探索预算要写 token 数）。
   * complete 只是它的薄封装：两处都走同一条调用路径，避免两份实现漂移。
   */
  completeWithUsage(messages: ChatMessage[], options?: CompleteOptions): Promise<CompletionResult>;
}

/** 配置不全时抛这个：调用方据此提示「去 .env 配 REASONING_MODEL_*」。 */
export class InferenceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InferenceConfigError';
  }
}

const DEFAULT_TEMPERATURE = 0;
const DEFAULT_MAX_TOKENS = 4096;

/** 默认按推理模型报错：PRD 解析是最早接入的调用方。 */
const DEFAULT_LABEL = 'REASONING_MODEL';

export interface CreateInferenceOptions {
  /** 配置前缀，只用于报错信息（VISION_MODEL / REASONING_MODEL），不影响调用 */
  label?: string;
  /**
   * 每次调用的观测出口（docs/05 §3.10）：cli 接到 trace / 控制台。
   * 本包不依赖 store，只发事件；抛错时也发一条 phase=error。
   */
  onCall?: (event: InferenceCallEvent) => void;
}

/** 一次模型调用的观测事件。messages 原样带上，由调用方决定打印多少。 */
export interface InferenceCallEvent {
  phase: 'request' | 'response' | 'error';
  model: string;
  messages: ChatMessage[];
  ms?: number;
  usage?: TokenUsage;
  text?: string;
  /** 部分模型（reasoner 系列）会返回 reasoning_content；没有就不填，不伪造 */
  reasoning?: string;
  error?: string;
}

/** 读 `reasoning_content`：OpenAI 兼容协议没有这个字段，只能按未知对象收窄。 */
function reasoningOf(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const record = message as Record<string, unknown>;
  const value = record.reasoning_content;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** 把本包的窄类型翻成 SDK 的联合类型：逐分支构造，不用 as 断言。 */
function toSdkPart(part: ContentPart): OpenAI.Chat.ChatCompletionContentPart {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text };
    case 'image':
      return {
        type: 'image_url',
        image_url: { url: 'data:' + part.mimeType + ';base64,' + part.data.toString('base64') },
      };
  }
}

function toSdkMessage(message: ChatMessage): OpenAI.Chat.ChatCompletionMessageParam {
  if (typeof message.content !== 'string') {
    if (message.role !== 'user') {
      throw new Error(
        message.role + ' 消息只支持纯文本：图片只能放在 user 消息里（OpenAI 兼容协议限制）',
      );
    }
    return { role: 'user', content: message.content.map(toSdkPart) };
  }
  switch (message.role) {
    case 'system':
      return { role: 'system', content: message.content };
    case 'user':
      return { role: 'user', content: message.content };
    case 'assistant':
      return { role: 'assistant', content: message.content };
  }
}

/**
 * 按已校验的配置造一个客户端。
 * 三个键缺一立刻抛错（AGENTS.md §3.5：不许跑到一半才炸）。
 */
export function createInference(
  config: ModelConfig,
  options: CreateInferenceOptions = {},
): InferenceClient {
  const label = options.label ?? DEFAULT_LABEL;
  const { baseUrl, model, apiKey } = config;
  if (baseUrl === undefined || model === undefined || apiKey === undefined) {
    throw new InferenceConfigError(
      '模型配置不全：请在 .env 里同时配置 ' +
        label +
        '_BASE_URL / ' +
        label +
        '_NAME / ' +
        label +
        '_API_KEY（参考 .env.example）',
    );
  }

  const sdk = new OpenAI({ baseURL: baseUrl, apiKey });
  const onCall = options.onCall;

  const client: InferenceClient = {
    async complete(messages, options) {
      const result = await client.completeWithUsage(messages, options);
      return result.text;
    },
    async completeWithUsage(messages, options) {
      if (messages.length === 0) {
        throw new Error('messages 为空：至少给一条 system 或 user 消息');
      }
      const timeoutMs = options?.timeoutMs;
      const startedAt = Date.now();
      onCall?.({ phase: 'request', model, messages });
      try {
        const response = await sdk.chat.completions.create(
          {
            model,
            messages: messages.map(toSdkMessage),
            temperature: options?.temperature ?? DEFAULT_TEMPERATURE,
            max_tokens: options?.maxTokens ?? DEFAULT_MAX_TOKENS,
          },
          timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) },
        );
        const message = response.choices[0]?.message;
        const content = message?.content;
        if (typeof content !== 'string' || content.trim() === '') {
          throw new Error('模型返回空内容：不返回空串，避免下游把空当合法（model=' + model + '）');
        }
        logger.debug('模型返回 ' + content.length + ' 字符（model=' + model + '）');
        const usage = response.usage;
        const result: CompletionResult =
          usage === undefined || usage === null
            ? { text: content }
            : {
                text: content,
                usage: {
                  promptTokens: usage.prompt_tokens,
                  completionTokens: usage.completion_tokens,
                  totalTokens: usage.total_tokens,
                },
              };
        const reasoning = reasoningOf(message);
        const event: InferenceCallEvent = {
          phase: 'response',
          model,
          messages,
          ms: Date.now() - startedAt,
          text: content,
        };
        if (result.usage !== undefined) event.usage = result.usage;
        if (reasoning !== undefined) event.reasoning = reasoning;
        onCall?.(event);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        onCall?.({ phase: 'error', model, messages, ms: Date.now() - startedAt, error: message });
        throw error;
      }
    },
  };
  return client;
}

/**
 * 模型爱套 ```json 围栏：剥掉，剥不掉就原样返回交给 JSON.parse 报错。
 * 放在 inference 是因为 target 与 judge 都要解析模型 JSON，两份实现必然漂移。
 */
export function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  const firstBreak = trimmed.indexOf('\n');
  const lastFence = trimmed.lastIndexOf('```');
  if (firstBreak === -1 || lastFence <= firstBreak) return trimmed;
  return trimmed.slice(firstBreak + 1, lastFence).trim();
}

/**
 * 从模型输出里取第一个完整的 JSON 值（对象或数组）。
 *
 * 实测模型会在 JSON 后面多写一段解释（或两个 JSON 粘连），直接 JSON.parse 会报
 * 「Unexpected non-whitespace character after JSON」。这里按括号配对截出第一个值，
 * 前后多余文字丢掉；截不出来就原样返回，让 JSON.parse 报出可定位的错误。
 */
export function extractJsonValue(text: string): string {
  const stripped = stripCodeFence(text);
  const objectStart = stripped.indexOf('{');
  const arrayStart = stripped.indexOf('[');
  let start = -1;
  if (objectStart === -1) start = arrayStart;
  else if (arrayStart === -1) start = objectStart;
  else start = Math.min(objectStart, arrayStart);
  if (start === -1) return stripped;

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < stripped.length; index += 1) {
    const char = stripped[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') {
      stack.push(char);
      continue;
    }
    if (char !== '}' && char !== ']') continue;
    const open = stack.pop();
    if ((char === '}' && open !== '{') || (char === ']' && open !== '[')) return stripped;
    if (stack.length === 0) return stripped.slice(start, index + 1);
  }
  return stripped;
}
