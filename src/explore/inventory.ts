/**
 * 页面清单与异常登记（docs/05 §2.7 / §3.7 验收②③）。
 *
 * 纯内存累加，落盘归 store：explore 不许依赖 store（docs/04 §4.1）。
 */
import type {
  ExploreAnomaly,
  ExploreInventory,
  ExplorePageRecord,
  LayoutNode,
} from '../contracts/index.js';
import { extractElements, flatten } from '../perception/index.js';

/** 标题只取顶部这么高比例内的文案：再往下就是内容区，不是标题。 */
const TITLE_TOP_RATIO = 0.15;
/** 标题最长截断：只做标签，不做判据。 */
const TITLE_MAX = 20;
/**
 * 零宽字符：布局树里常见（图标占位、排版用的 \u200B），trim 去不掉，
 * 不剥掉就会得到「看起来是空字符串」的标题。
 */
const INVISIBLE = /[\u200B-\u200D\uFEFF]/g;

export interface RecordPageInput {
  signature: string;
  stepIndex: number;
  layout: LayoutNode | null;
  /** PAGE_ERROR_PATTERNS：命中即记进 errorTexts */
  errorPatterns: string[];
  /** 首次见到该页面的证据路径（来自 runner 落盘） */
  screenshotPath?: string;
}

export interface InventoryBuilder {
  /**
   * 记一次页面观测，返回该页面的清单条目（首次见到时新建）。
   * 返回条目而不是 void：调用方要据此登记 error-text 异常，不该自己再扫一遍布局树。
   */
  recordPage(input: RecordPageInput): ExplorePageRecord;
  recordAnomaly(anomaly: ExploreAnomaly): void;
  toJson(): ExploreInventory;
}

/** 标题是启发式标签：取顶部区域第一段非空文案，取不到就不写。 */
function titleOf(layout: LayoutNode | null): string | undefined {
  if (layout === null) return undefined;
  const screen = layout.bounds;
  const limit = screen.top + (screen.bottom - screen.top) * TITLE_TOP_RATIO;
  for (const node of flatten(layout)) {
    if (node.text === undefined) continue;
    const text = node.text.replace(INVISIBLE, '').trim();
    if (text === '') continue;
    if (node.bounds.top > limit) continue;
    return text.length > TITLE_MAX ? text.slice(0, TITLE_MAX) : text;
  }
  return undefined;
}

function errorTextsOf(layout: LayoutNode | null, patterns: string[]): string[] {
  if (layout === null) return [];
  const texts: string[] = [];
  for (const node of flatten(layout)) {
    if (node.text !== undefined) texts.push(node.text);
  }
  return patterns.filter((pattern) => texts.some((text) => text.includes(pattern)));
}

export function createInventory(runId: string): InventoryBuilder {
  const pages: ExplorePageRecord[] = [];
  const bySignature = new Map<string, ExplorePageRecord>();
  const anomalies: ExploreAnomaly[] = [];

  return {
    recordPage(input: RecordPageInput): ExplorePageRecord {
      const existing = bySignature.get(input.signature);
      if (existing !== undefined) {
        existing.visits += 1;
        if (existing.screenshotPath === undefined && input.screenshotPath !== undefined) {
          existing.screenshotPath = input.screenshotPath;
        }
        return existing;
      }
      const record: ExplorePageRecord = {
        signature: input.signature,
        firstSeenStep: input.stepIndex,
        visits: 1,
        clickableCount:
          input.layout === null ? 0 : extractElements(input.layout, { clickableOnly: true }).length,
        errorTexts: errorTextsOf(input.layout, input.errorPatterns),
      };
      const title = titleOf(input.layout);
      if (title !== undefined) record.title = title;
      if (input.screenshotPath !== undefined) record.screenshotPath = input.screenshotPath;
      bySignature.set(input.signature, record);
      pages.push(record);
      return record;
    },

    recordAnomaly(anomaly: ExploreAnomaly): void {
      anomalies.push(anomaly);
    },

    toJson(): ExploreInventory {
      return { runId, pages, anomalies };
    },
  };
}
