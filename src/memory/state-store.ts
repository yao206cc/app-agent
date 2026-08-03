import crypto from 'node:crypto';
import type { PageDescription } from '../types.js';

/**
 * 为 PageDescription 生成状态指纹。
 *
 * 指纹组合规则：
 * - page_type：页面类型
 * - visible_text 的 md5 哈希前 8 位：用于识别页面可见文本内容
 * - elements.length：页面元素数量
 *
 * 最终返回格式为 `${page_type}:${textHash}:${elementsCount}`。
 *
 * @param pageDesc - 视觉模型输出的页面描述
 * @returns 状态指纹字符串
 */
export function fingerprint(pageDesc: PageDescription): string {
  const textHash = crypto
    .createHash('md5')
    .update(pageDesc.visible_text)
    .digest('hex')
    .slice(0, 8);
  const elementsCount = pageDesc.elements.length;
  return `${pageDesc.page_type}:${textHash}:${elementsCount}`;
}

/**
 * 状态存储，维护已访问指纹集合与连续重复计数。
 *
 * 典型调用流程：
 * 1. 调用 `fingerprint(pageDesc)` 生成指纹
 * 2. `isVisited(fp)` 判断是否已访问
 *    - 若返回 true，调用 `incrementRepeat()` 累加重复计数
 *    - 若返回 false，调用 `markVisited(fp)` 标记已访问，并 `resetRepeat()` 重置计数
 * 3. 调用 `shouldForceBack()` 判断是否触发 back 信号
 */
export class StateStore {
  /** 已访问指纹集合 */
  private visited: Set<string> = new Set();

  /** 当前连续重复计数 */
  private repeatCount: number = 0;

  /** 触发强制 back 的连续重复阈值 */
  private static readonly REPEAT_THRESHOLD = 3;

  /**
   * 判断指纹是否已被访问过。
   *
   * @param fingerprint - 状态指纹字符串
   * @returns 已访问返回 true，否则返回 false
   */
  isVisited(fingerprint: string): boolean {
    return this.visited.has(fingerprint);
  }

  /**
   * 标记指纹为已访问。
   *
   * @param fingerprint - 状态指纹字符串
   */
  markVisited(fingerprint: string): void {
    this.visited.add(fingerprint);
  }

  /**
   * 获取当前连续重复计数。
   *
   * @returns 当前重复计数
   */
  getRepeatCount(): number {
    return this.repeatCount;
  }

  /**
   * 连续重复计数 +1。
   */
  incrementRepeat(): void {
    this.repeatCount += 1;
  }

  /**
   * 重置连续重复计数为 0。
   */
  resetRepeat(): void {
    this.repeatCount = 0;
  }

  /**
   * 获取已访问状态总数。
   *
   * @returns 已访问指纹的数量
   */
  getVisitedCount(): number {
    return this.visited.size;
  }

  /**
   * 获取所有已访问指纹列表。
   *
   * @returns 已访问指纹字符串数组
   */
  getVisitedList(): string[] {
    return Array.from(this.visited);
  }

  /**
   * 判断是否应触发 back 信号。
   *
   * 当连续重复计数 >= 3 时返回 true，调用方应执行返回操作以跳出当前循环。
   *
   * @returns 满足触发条件返回 true，否则返回 false
   */
  shouldForceBack(): boolean {
    return this.repeatCount >= StateStore.REPEAT_THRESHOLD;
  }
}
