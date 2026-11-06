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
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface CompleteOptions {
  /** 默认 0：定点解析要可复现，不允许发散 */
  temperature?: number;
  maxTokens?: number;
}

export interface InferenceClient {
  complete(messages: ChatMessage[], options?: CompleteOptions): Promise<string>;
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

/** 把本包的窄类型翻成 SDK 的联合类型：逐分支构造，不用 as 断言。 */
function toSdkMessage(message: ChatMessage): OpenAI.Chat.ChatCompletionMessageParam {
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
export function createInference(config: ModelConfig): InferenceClient {
  const { baseUrl, model, apiKey } = config;
  if (baseUrl === undefined || model === undefined || apiKey === undefined) {
    throw new InferenceConfigError(
      '模型配置不全：请在 .env 里同时配置 REASONING_MODEL_BASE_URL / REASONING_MODEL_NAME / REASONING_MODEL_API_KEY（参考 .env.example）',
    );
  }

  const client = new OpenAI({ baseURL: baseUrl, apiKey });

  return {
    async complete(messages, options) {
      if (messages.length === 0) {
        throw new Error('messages 为空：至少给一条 system 或 user 消息');
      }
      const response = await client.chat.completions.create({
        model,
        messages: messages.map(toSdkMessage),
        temperature: options?.temperature ?? DEFAULT_TEMPERATURE,
        max_tokens: options?.maxTokens ?? DEFAULT_MAX_TOKENS,
      });
      const content = response.choices[0]?.message?.content;
      if (typeof content !== 'string' || content.trim() === '') {
        throw new Error('模型返回空内容：不返回空串，避免下游把空当合法（model=' + model + '）');
      }
      logger.debug('模型返回 ' + content.length + ' 字符（model=' + model + '）');
      return content;
    },
  };
}
