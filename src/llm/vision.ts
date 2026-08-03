import { LLMClient, parseJSONResponse } from './client.js';
import { VISION_ANALYZE_PROMPT } from './prompts.js';
import { logger } from '../logger.js';
import type { PageDescription, UIElement, UIElementType } from '../types.js';

/** 当无法从 Buffer 解析出图片尺寸时使用的默认宽度上限。 */
const DEFAULT_MAX_WIDTH = 2000;

/** 当无法从 Buffer 解析出图片尺寸时使用的默认高度上限。 */
const DEFAULT_MAX_HEIGHT = 4000;

/** PNG 文件签名（8 字节）。 */
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** 合法的 UI 元素类型集合，用于校验模型返回的 `type` 字段。 */
const VALID_ELEMENT_TYPES = new Set<UIElementType>([
  'button',
  'card',
  'tab',
  'input',
  'image',
  'text',
  'link',
]);

/**
 * 从 PNG Buffer 解析图片尺寸。
 *
 * PNG 文件结构：8 字节签名 + IHDR chunk（4 字节长度 + 4 字节 "IHDR" + 13 字节数据）。
 * IHDR 数据前 8 字节为大端序的 `width`（4 字节）与 `height`（4 字节），
 * 即 width 位于 buffer 偏移 16，height 位于偏移 20。
 *
 * @param buffer PNG 图片 buffer。
 * @returns `{ width, height }`；若不是 PNG 或 buffer 过短或尺寸非法则返回 `null`。
 */
function parsePngSize(
  buffer: Buffer,
): { width: number; height: number } | null {
  if (buffer.length < 24) {
    return null;
  }
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

/**
 * 视觉模型页面理解器。
 *
 * 封装视觉模型调用，将手机截图转化为结构化的 {@link PageDescription}，
 * 并对返回元素的 bbox 进行坐标校验，过滤越界元素。
 */
export class VisionAnalyzer {
  private readonly client: LLMClient;

  /**
   * @param client 已配置好的视觉模型 {@link LLMClient} 实例。
   */
  constructor(client: LLMClient) {
    this.client = client;
  }

  /**
   * 分析截图，返回结构化页面描述。
   *
   * 流程：
   * 1. 尝试从 PNG 头解析截图尺寸（失败时使用默认上限 2000×4000）；
   * 2. 将截图 buffer 转 base64；
   * 3. 调用 {@link LLMClient.chatWithImage} 传入 {@link VISION_ANALYZE_PROMPT}；
   * 4. 使用 {@link parseJSONResponse} 解析返回为 JSON；
   * 5. 规范化为 {@link PageDescription}，并通过 {@link filterValidElements}
   *    过滤掉 bbox 越界的元素。
   *
   * @param screenshot 截图二进制数据（PNG）。
   * @returns 结构化页面描述。
   * @throws 当视觉模型调用或 JSON 解析失败时抛出对应错误。
   */
  async describe(screenshot: Buffer): Promise<PageDescription> {
    const { width: maxWidth, height: maxHeight } =
      parsePngSize(screenshot) ?? {
        width: DEFAULT_MAX_WIDTH,
        height: DEFAULT_MAX_HEIGHT,
      };

    const base64 = screenshot.toString('base64');
    const rawText = await this.client.chatWithImage(
      base64,
      VISION_ANALYZE_PROMPT,
    );
    const json = parseJSONResponse(rawText);

    const pageType =
      typeof json.page_type === 'string' ? json.page_type : '';
    const visibleText =
      typeof json.visible_text === 'string' ? json.visible_text : '';

    const rawElements = Array.isArray(json.elements) ? json.elements : [];
    const elements = this.filterValidElements(
      this.normalizeElements(rawElements),
      maxWidth,
      maxHeight,
    );

    logger.debug(
      { pageType, elementCount: elements.length, maxWidth, maxHeight },
      'Vision analysis completed.',
    );

    return { page_type: pageType, elements, visible_text: visibleText };
  }

  /**
   * 将原始 JSON 中的 elements 数组规范化为 {@link UIElement}。
   *
   * 跳过字段缺失或类型不合法的元素。
   *
   * @param raw 原始 elements 数组。
   * @returns 规范化后的 UIElement 数组。
   */
  private normalizeElements(raw: unknown[]): UIElement[] {
    const elements: UIElement[] = [];
    for (const item of raw) {
      const el = this.normalizeElement(item);
      if (el) {
        elements.push(el);
      }
    }
    return elements;
  }

  /**
   * 规范化单个元素。
   *
   * 校验 `type` 必须是合法的 {@link UIElementType}，`text` 必须为字符串，
   * `bbox` 必须是 4 个有限数字组成的数组。
   *
   * @param item 原始元素对象。
   * @returns 合法 UIElement 或 `null`。
   */
  private normalizeElement(item: unknown): UIElement | null {
    if (typeof item !== 'object' || item === null) {
      return null;
    }
    const obj = item as Record<string, unknown>;
    const { type, text, bbox } = obj;

    if (
      typeof type !== 'string' ||
      !VALID_ELEMENT_TYPES.has(type as UIElementType)
    ) {
      return null;
    }
    if (typeof text !== 'string') {
      return null;
    }
    if (
      !Array.isArray(bbox) ||
      bbox.length !== 4 ||
      !bbox.every(
        (n) => typeof n === 'number' && Number.isFinite(n),
      )
    ) {
      return null;
    }

    return {
      type: type as UIElementType,
      text,
      bbox: [bbox[0], bbox[1], bbox[2], bbox[3]],
    };
  }

  /**
   * 校验 bbox 是否落在截图范围内。
   *
   * 校验规则：
   * - `width`、`height` 为正数；
   * - `x >= 0` 且 `y >= 0`；
   * - `x + width <= maxWidth`；
   * - `y + height <= maxHeight`。
   *
   * @param bbox      待校验的边界框 `[x, y, width, height]`。
   * @param maxWidth  截图最大宽度（像素）。
   * @param maxHeight 截图最大高度（像素）。
   * @returns 合法返回 `true`，否则 `false`。
   */
  validateBbox(
    bbox: [number, number, number, number],
    maxWidth: number,
    maxHeight: number,
  ): boolean {
    const [x, y, width, height] = bbox;
    if (width <= 0 || height <= 0) {
      return false;
    }
    if (x < 0 || y < 0) {
      return false;
    }
    if (x + width > maxWidth) {
      return false;
    }
    if (y + height > maxHeight) {
      return false;
    }
    return true;
  }

  /**
   * 过滤掉 bbox 越界的元素。
   *
   * @param elements  待过滤的元素数组。
   * @param maxWidth  截图最大宽度（像素）。
   * @param maxHeight 截图最大高度（像素）。
   * @returns 通过 {@link validateBbox} 校验的元素数组。
   */
  filterValidElements(
    elements: UIElement[],
    maxWidth: number,
    maxHeight: number,
  ): UIElement[] {
    return elements.filter((el) =>
      this.validateBbox(el.bbox, maxWidth, maxHeight),
    );
  }
}
