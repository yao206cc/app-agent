import crypto from 'node:crypto';

import { logger } from '../logger.js';

/** 允许保留的属性名集合（小写）。 */
const ALLOWED_ATTRIBUTES: ReadonlySet<string> = new Set([
  'class',
  'id',
  'href',
  'src',
  'disabled',
]);

/** 默认截断长度。 */
const DEFAULT_MAX_LENGTH = 5000;

/** 截断后追加的标记。 */
const TRUNCATE_SUFFIX = '...[truncated]';

/** HTML 空元素标签集合（不计入嵌套深度）。 */
const VOID_TAGS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** 关键元素 class 关键词（用于 extractKeyElements）。 */
const KEY_CLASS_KEYWORDS = '(?:price|title|name)';

/**
 * DOM 清洗与快照工具。
 *
 * 用于在 LLM 推理前对原始 pageSource（HTML/XML 字符串）进行清洗、压缩、
 * 限长与结构 hash 生成，以降低 token 消耗并支持 DOM 结构变化检测。
 */
export class DomCleaner {
  /**
   * 清洗原始 DOM 字符串。
   *
   * 清洗规则：
   * 1. 删除 `<script>` / `<style>` / `<svg>` 标签及其内容
   * 2. 删除 `<meta>` / `<link>` 标签
   * 3. 删除 HTML 注释 `<!-- ... -->`
   * 4. 仅保留 tag、class、id、href、src、disabled、aria-* 属性，移除其他属性
   * 5. 压缩连续空白为单个空格
   *
   * @param rawDom - 原始 pageSource（HTML/XML 字符串）
   * @returns 清洗后的 DOM 字符串
   */
  clean(rawDom: string): string {
    if (!rawDom) return '';

    let dom = rawDom;

    // 1. 删除 script / style / svg 块（含内容），支持跨行
    dom = dom.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    dom = dom.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
    dom = dom.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '');

    // 2. 删除 HTML 注释
    dom = dom.replace(/<!--[\s\S]*?-->/g, '');

    // 3. 删除 meta / link 标签
    dom = dom.replace(/<meta\b[^>]*>/gi, '');
    dom = dom.replace(/<link\b[^>]*>/gi, '');

    // 4. 过滤标签属性，仅保留允许的属性
    dom = dom.replace(/<(\w+)([^>]*)>/g, (_match, tagName: string, attrStr: string) => {
      const kept = this.filterAttributes(attrStr);
      return kept ? `<${tagName} ${kept}>` : `<${tagName}>`;
    });

    // 5. 压缩连续空白为单个空格
    dom = dom.replace(/\s+/g, ' ').trim();

    logger.debug(
      { inputLen: rawDom.length, outputLen: dom.length },
      'DOM cleaned.',
    );

    return dom;
  }

  /**
   * 截断 DOM 字符串到指定长度。
   *
   * 若超过 maxLength，则在不超过 maxLength 的前提下尽量在标签边界截断
   * （查找最近的 `>` 作为截断点，避免截断在标签中间），并在末尾追加
   * `...[truncated]` 标记。
   *
   * @param dom       - 待截断的 DOM 字符串
   * @param maxLength - 最大长度（默认 5000）
   * @returns 截断后的字符串
   */
  truncate(dom: string, maxLength: number = DEFAULT_MAX_LENGTH): string {
    if (dom.length <= maxLength) return dom;

    const suffix = TRUNCATE_SUFFIX;
    const budget = maxLength - suffix.length;
    if (budget <= 0) {
      // 极端情况：maxLength 过小，仅返回截断后的后缀
      return suffix.slice(0, maxLength);
    }

    // 在 budget 范围内查找最近的 '>' 作为截断点（标签边界）
    let cut = budget;
    const lastGt = dom.lastIndexOf('>', budget - 1);
    if (lastGt >= 0) {
      cut = lastGt + 1;
    }
    return dom.slice(0, cut) + suffix;
  }

  /**
   * 生成 DOM 结构 hash。
   *
   * 对输入 DOM 取 md5 hash，返回前 16 位。用于检测 DOM 结构变化。
   * 建议传入 {@link clean} 处理后的 DOM 以获得稳定的结构指纹。
   *
   * @param dom - DOM 字符串（建议先经过 clean 处理）
   * @returns md5 hash 前 16 位
   */
  hash(dom: string): string {
    return crypto
      .createHash('md5')
      .update(dom)
      .digest('hex')
      .slice(0, 16);
  }

  /**
   * 提取关键元素文本。
   *
   * 提取规则：
   * - 所有 `<button>` / `<a>` 标签的文本内容
   * - class 含 price / title / name 关键词的元素的文本内容
   *
   * @param dom - DOM 字符串
   * @returns 关键元素文本数组
   */
  extractKeyElements(dom: string): string[] {
    const results: string[] = [];

    // 提取 button / a 标签的文本
    const tagRegex = /<(button|a)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
    let m: RegExpExecArray | null;
    while ((m = tagRegex.exec(dom)) !== null) {
      const text = this.extractText(m[2]).trim();
      if (text) results.push(text);
    }

    // 提取 class 含 price/title/name 的元素的文本
    const classRegex = new RegExp(
      `<([a-zA-Z]\\w*)\\b[^>]*\\bclass\\s*=\\s*["'][^"']*\\b${KEY_CLASS_KEYWORDS}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/\\1\\s*>`,
      'gi',
    );
    while ((m = classRegex.exec(dom)) !== null) {
      const text = this.extractText(m[2]).trim();
      if (text) results.push(text);
    }

    return results;
  }

  /**
   * 获取 DOM 结构摘要。
   *
   * @param dom - DOM 字符串
   * @returns 包含标签数量、最大嵌套深度、结构 hash 的对象
   */
  getStructureSummary(dom: string): {
    tagCount: number;
    depth: number;
    hash: string;
  } {
    return {
      tagCount: this.countTags(dom),
      depth: this.maxDepth(dom),
      hash: this.hash(dom),
    };
  }

  /**
   * 过滤属性字符串，仅保留允许的属性。
   *
   * 允许保留的属性：class、id、href、src、disabled 以及所有 aria-* 属性。
   * 布尔属性（如 disabled）以无值形式保留。
   *
   * @param attrStr - 标签内的属性字符串（不含尖括号）
   * @returns 重组后的属性字符串（如 `class="btn" id="go"`）
   */
  private filterAttributes(attrStr: string): string {
    const attrRegex = /([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    const kept: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = attrRegex.exec(attrStr)) !== null) {
      const name = m[1];
      const value = m[2] ?? m[3] ?? m[4] ?? null;
      if (!this.isAllowedAttr(name)) continue;
      if (value !== null) {
        kept.push(`${name}="${value}"`);
      } else {
        kept.push(name);
      }
    }
    return kept.join(' ');
  }

  /**
   * 判断属性名是否允许保留。
   *
   * @param name - 属性名（原始大小写）
   * @returns 允许保留返回 true
   */
  private isAllowedAttr(name: string): boolean {
    const lower = name.toLowerCase();
    if (ALLOWED_ATTRIBUTES.has(lower)) return true;
    if (lower.startsWith('aria-')) return true;
    return false;
  }

  /**
   * 从一段 HTML 片段中提取纯文本（移除标签）。
   *
   * @param html - HTML 片段
   * @returns 纯文本
   */
  private extractText(html: string): string {
    return html
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * 统计开标签数量。
   *
   * 仅统计 `<tag` 形式的开标签（含自闭合标签），不计入闭标签 `</tag>`。
   *
   * @param dom - DOM 字符串
   * @returns 标签数量
   */
  private countTags(dom: string): number {
    const matches = dom.match(/<(\w+)/g);
    return matches ? matches.length : 0;
  }

  /**
   * 计算最大嵌套深度。
   *
   * 通过遍历开闭标签栈深度计算。自闭合标签（如 `<br/>`）与 HTML 空元素
   * （如 `<img>`）不计入深度。
   *
   * @param dom - DOM 字符串
   * @returns 最大嵌套深度
   */
  private maxDepth(dom: string): number {
    const tagRegex = /<\/?(\w+)[^>]*\/?>/g;
    let depth = 0;
    let maxDepth = 0;
    let m: RegExpExecArray | null;
    while ((m = tagRegex.exec(dom)) !== null) {
      const token = m[0];
      const tagName = m[1].toLowerCase();
      const isClose = token.startsWith('</');
      const isSelfClose = token.endsWith('/>');
      if (isClose) {
        if (depth > 0) depth--;
      } else if (isSelfClose || VOID_TAGS.has(tagName)) {
        continue;
      } else {
        depth++;
        if (depth > maxDepth) maxDepth = depth;
      }
    }
    return maxDepth;
  }
}

export default DomCleaner;
