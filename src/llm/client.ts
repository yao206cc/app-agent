import OpenAI from 'openai';
import { logger } from '../logger.js';

/** 默认请求超时时间（毫秒）。 */
const DEFAULT_TIMEOUT_MS = 60_000;

/** 视觉模型默认 system prompt。 */
const DEFAULT_VISION_SYSTEM_PROMPT =
  'You are a visual UI analysis assistant. Examine the provided screenshot and follow the user instruction precisely.';

/**
 * LLM 请求超时错误。
 *
 * 当 OpenAI 兼容 API 请求超过 {@link DEFAULT_TIMEOUT_MS} 未响应时抛出。
 */
export class LLMTimeoutError extends Error {
  /**
   * @param message 错误描述。
   * @param options.cause 原始 SDK 错误。
   */
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LLMTimeoutError';
  }
}

/**
 * LLM 限流错误。
 *
 * 当 API 返回 HTTP 429 时抛出。
 */
export class LLMRateLimitError extends Error {
  /**
   * @param message 错误描述。
   * @param options.cause 原始 SDK 错误。
   */
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LLMRateLimitError';
  }
}

/**
 * JSON 解析失败错误。
 *
 * 当 LLM 返回的文本无法解析为 JSON 时抛出，携带原始响应文本以便排查。
 */
export class JSONParseError extends Error {
  /** 触发解析失败的原始响应文本。 */
  readonly rawText: string;

  /**
   * @param message 错误描述。
   * @param rawText 触发解析失败的原始响应文本。
   * @param options.cause 原始解析错误。
   */
  constructor(message: string, rawText: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'JSONParseError';
    this.rawText = rawText;
  }
}

/**
 * 尝试将 LLM 返回的文本解析为 JSON 对象。
 *
 * 解析顺序：
 * 1. 直接 `JSON.parse`；
 * 2. 失败则用正则提取 ```json ... ``` 代码块后再 `JSON.parse`；
 * 3. 仍失败则抛出 {@link JSONParseError}。
 *
 * @param text LLM 返回的原始文本。
 * @returns 解析后的 JSON 对象。
 * @throws {JSONParseError} 当文本无法解析为 JSON 时。
 */
export function parseJSONResponse(text: string): Record<string, unknown> {
  const trimmed = text.trim();

  // 1. 直接解析
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    // 继续尝试代码块提取
  }

  // 2. 提取 ```json ... ``` 代码块
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim()) as Record<string, unknown>;
    } catch {
      // 继续抛出错误
    }
  }

  // 3. 解析失败
  throw new JSONParseError('Failed to parse LLM response as JSON.', trimmed);
}

/**
 * LLM 客户端构造参数。
 */
export interface LLMClientOptions {
  /** OpenAI 兼容 API 的 base URL。 */
  baseUrl: string;
  /** 默认调用的模型名称。 */
  modelName: string;
  /** API 密钥。 */
  apiKey: string;
}

/**
 * 封装 OpenAI 兼容 API 的 LLM 客户端。
 *
 * 支持视觉模型调用（图片 + 文本）、纯文本调用以及强制 JSON 输出调用，
 * 并将 SDK 错误统一转换为可识别的自定义错误类型。
 */
export class LLMClient {
  private readonly client: OpenAI;
  private readonly modelName: string;

  /**
   * @param options.baseUrl   API base URL。
   * @param options.modelName 默认模型名称。
   * @param options.apiKey    API 密钥。
   */
  constructor({ baseUrl, modelName, apiKey }: LLMClientOptions) {
    this.client = new OpenAI({
      baseURL: baseUrl,
      apiKey,
      timeout: DEFAULT_TIMEOUT_MS,
    });
    this.modelName = modelName;
  }

  /**
   * 调用视觉模型，传入 base64 图片与文本指令。
   *
   * 构造 system prompt + user message（含 `image_url`，格式为
   * `data:image/png;base64,{base64}`）后调用聊天补全接口。
   *
   * @param imageBase64 不含 data URI 前缀的 base64 图片字符串。
   * @param prompt       用户文本指令。
   * @returns 模型返回的文本。
   * @throws {LLMTimeoutError} 请求超时。
   * @throws {LLMRateLimitError} 触发限流（HTTP 429）。
   */
  async chatWithImage(imageBase64: string, prompt: string): Promise<string> {
    const messages: OpenAI.ChatCompletionMessageParam[] = [
      { role: 'system', content: DEFAULT_VISION_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          {
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${imageBase64}` },
          },
        ],
      },
    ];
    return this.chat(messages);
  }

  /**
   * 调用文本模型，接收 OpenAI 格式的 messages 数组。
   *
   * @param messages OpenAI chat completions messages。
   * @returns 模型返回的文本。
   * @throws {LLMTimeoutError} 请求超时。
   * @throws {LLMRateLimitError} 触发限流（HTTP 429）。
   */
  async chat(messages: OpenAI.ChatCompletionMessageParam[]): Promise<string> {
    return this.callChat(messages);
  }

  /**
   * 调用模型并强制返回 JSON 对象。
   *
   * 通过 `response_format: { type: 'json_object' }` 强制 JSON 输出，
   * 随后使用 {@link parseJSONResponse} 解析。解析失败时记录原始响应文本到日志，
   * 并抛出 {@link JSONParseError}。
   *
   * @typeParam T 期望的 JSON 结构类型，默认 `Record<string, unknown>`。
   * @param messages OpenAI chat completions messages。
   * @returns 解析后的 JSON 对象。
   * @throws {JSONParseError} 响应无法解析为 JSON。
   * @throws {LLMTimeoutError} 请求超时。
   * @throws {LLMRateLimitError} 触发限流（HTTP 429）。
   */
  async chatForJSON<T = Record<string, unknown>>(
    messages: OpenAI.ChatCompletionMessageParam[],
  ): Promise<T> {
    const text = await this.callChat(messages, {
      response_format: { type: 'json_object' },
    });
    try {
      return parseJSONResponse(text) as unknown as T;
    } catch (err) {
      if (err instanceof JSONParseError) {
        logger.error(
          { rawText: err.rawText, modelName: this.modelName },
          'Failed to parse LLM JSON response.',
        );
      }
      throw err;
    }
  }

  /**
   * 调用聊天补全接口的内部方法，统一处理错误转换。
   *
   * @param messages OpenAI chat completions messages。
   * @param options.response_format 可选的响应格式（用于强制 JSON）。
   * @returns 模型返回的文本。
   */
  private async callChat(
    messages: OpenAI.ChatCompletionMessageParam[],
    options?: { response_format?: OpenAI.ResponseFormatJSONObject },
  ): Promise<string> {
    try {
      const response = await this.client.chat.completions.create({
        model: this.modelName,
        messages,
        response_format: options?.response_format,
      });
      const content = response.choices[0]?.message?.content;
      if (!content) {
        throw new Error(`LLM "${this.modelName}" returned empty content.`);
      }
      return content;
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  /**
   * 将 OpenAI SDK 抛出的错误转换为自定义错误类型。
   *
   * - 超时 → {@link LLMTimeoutError}（记录日志）
   * - 限流（429）→ {@link LLMRateLimitError}（记录日志）
   * - 其他错误原样抛出
   *
   * @returns 该方法永不返回（始终抛出）。
   */
  private wrapError(err: unknown): never {
    if (err instanceof OpenAI.APIConnectionTimeoutError) {
      logger.error(
        { err, modelName: this.modelName },
        `LLM request timed out after ${DEFAULT_TIMEOUT_MS}ms.`,
      );
      throw new LLMTimeoutError(
        `LLM request timed out after ${DEFAULT_TIMEOUT_MS}ms.`,
        { cause: err },
      );
    }
    if (err instanceof OpenAI.RateLimitError) {
      logger.warn(
        { err, modelName: this.modelName },
        'LLM rate limit exceeded (HTTP 429).',
      );
      throw new LLMRateLimitError('LLM rate limit exceeded (HTTP 429).', {
        cause: err,
      });
    }
    throw err;
  }
}
