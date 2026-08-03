import type { PageDescription } from '../types.js';
import { fingerprint } from './state-store.js';
import type { HistoryStore } from './history.js';
import type { ExploreGraph } from './explore-graph.js';
import type { ElementSemanticStore } from './element-semantic.js';
import type { PageClassifier } from './page-classifier.js';
import { logger } from '../logger.js';

/**
 * 组装后的 LLM 上下文。
 */
export interface AssembledContext {
  /** 热记忆文本 */
  hot_memory: string;
  /** 温记忆文本 */
  warm_memory: string;
  /** 估计 token 数 */
  total_estimated_tokens: number;
  /** 是否因超预算截断 */
  truncated: boolean;
}

/** 热记忆保留的最近动作步数 */
const HOT_MEMORY_STEPS = 5;

/** 温记忆标题 */
const WARM_MEMORY_HEADER = '[页面认知]';

/** 温记忆各段落标签 */
const WARM_LABEL_CATEGORY = '当前页面分类';
const WARM_LABEL_ELEMENTS = '已知元素语义';
const WARM_LABEL_EXPLORE = '可探索方向';
const WARM_LABEL_SIMILAR = '相似页面经验';

/** 相似页面经验输出的最大条目数，避免温记忆过长 */
const MAX_SIMILAR_EXPERIENCE_ITEMS = 5;

/** 检查相似元素时遍历当前页面元素的上限，避免元素过多导致检索耗时 */
const MAX_ELEMENTS_TO_CHECK = 10;

/**
 * 分层记忆上下文整合器（二期 Task 18）。
 *
 * 将探索过程中的多维记忆整合为 LLM 可消费的文本上下文：
 * - **热记忆**（Hot Memory）：最近 5 步动作摘要，反映即时上下文
 * - **温记忆**（Warm Memory）：页面分类、元素语义、探索建议、相似页面经验，反映中长期认知
 *
 * 在 token 预算受限时，按优先级截断温记忆（相似页面经验最先被截断），
 * 保证核心信息能够进入 LLM 上下文。
 *
 * 冷启动场景（记忆为空）下各方法均返回简化提示文本，不抛出错误。
 */
export class MemoryContext {
  /** 动作历史存储（热记忆来源） */
  private readonly historyStore: HistoryStore;
  /** 页面分类器（温记忆：页面分类） */
  private readonly pageClassifier: PageClassifier;
  /** 元素语义库（温记忆：元素语义与相似经验） */
  private readonly elementSemanticStore: ElementSemanticStore;
  /** 探索图谱（温记忆：探索建议） */
  private readonly exploreGraph: ExploreGraph;

  /**
   * 创建记忆上下文整合器。
   *
   * @param historyStore         - 动作历史存储（热记忆来源）
   * @param pageClassifier       - 页面分类器（温记忆：页面分类）
   * @param elementSemanticStore - 元素语义库（温记忆：元素语义与相似经验）
   * @param exploreGraph         - 探索图谱（温记忆：探索建议）
   */
  constructor(
    historyStore: HistoryStore,
    pageClassifier: PageClassifier,
    elementSemanticStore: ElementSemanticStore,
    exploreGraph: ExploreGraph,
  ) {
    this.historyStore = historyStore;
    this.pageClassifier = pageClassifier;
    this.elementSemanticStore = elementSemanticStore;
    this.exploreGraph = exploreGraph;
  }

  // ===== SubTask 18.1: 热记忆 =====

  /**
   * 获取热记忆：最近 5 步动作的文本摘要。
   *
   * 复用 {@link HistoryStore.getRecentSummary} 生成最近 5 步动作摘要，
   * 并加上 `[最近动作历史]` 标题。冷启动（无历史记录）时返回简化提示文本。
   *
   * @returns 热记忆文本
   */
  getHotMemory(): string {
    const summary = this.historyStore.getRecentSummary(HOT_MEMORY_STEPS);
    if (!summary) {
      return '[最近动作历史]\n（暂无历史记录）';
    }
    return `[最近动作历史]\n${summary}`;
  }

  // ===== SubTask 18.2: 温记忆 =====

  /**
   * 获取温记忆：检索相关图谱节点和元素语义，组装为页面认知文本。
   *
   * 检索内容：
   * 1. 当前页面分类（{@link PageClassifier.getCategoryDescription}）
   * 2. 当前页面已学习的元素语义（{@link ElementSemanticStore.getLearnedElementsByPage}）
   * 3. 从当前页面出发的探索建议（{@link ExploreGraph.suggestNextUnexplored}）
   * 4. 相似页面的元素语义（{@link ElementSemanticStore.findSimilarElements}）
   *
   * 冷启动阶段（记忆为空）返回简化文本，不报错。
   *
   * @param currentPageDesc - 当前页面描述
   * @returns 温记忆文本
   */
  getWarmMemory(currentPageDesc: PageDescription): string {
    const sections = this.buildWarmMemorySections(currentPageDesc);
    return this.composeWarmMemoryText(sections);
  }

  /**
   * 构建温记忆的四个段落文本。
   *
   * @param currentPageDesc - 当前页面描述
   * @returns 四个段落的文本
   */
  private buildWarmMemorySections(currentPageDesc: PageDescription): {
    category: string;
    elements: string;
    explore: string;
    similar: string;
  } {
    const fp = fingerprint(currentPageDesc);
    const pageType = currentPageDesc.page_type;

    return {
      category: this.buildCategorySection(fp),
      elements: this.buildElementsSection(fp),
      explore: this.buildExploreSection(fp),
      similar: this.buildSimilarSection(currentPageDesc, pageType, fp),
    };
  }

  /**
   * 构建页面分类段落。
   *
   * @param fp - 当前页面指纹
   * @returns 分类段落文本
   */
  private buildCategorySection(fp: string): string {
    const desc = this.pageClassifier.getCategoryDescription(fp);
    return `${WARM_LABEL_CATEGORY}: ${desc}`;
  }

  /**
   * 构建已知元素语义段落。
   *
   * @param fp - 当前页面指纹
   * @returns 元素语义段落文本
   */
  private buildElementsSection(fp: string): string {
    const learned = this.elementSemanticStore.getLearnedElementsByPage(fp);
    if (learned.length === 0) {
      return `${WARM_LABEL_ELEMENTS}: 暂无`;
    }
    const items = learned
      .map((el) => `${el.element_text}→${el.semantic_role || '未知'}`)
      .join(', ');
    return `${WARM_LABEL_ELEMENTS}: ${items}`;
  }

  /**
   * 构建探索建议段落。
   *
   * 统计从当前页面可达且目标节点未访问的去重数量。
   *
   * @param fp - 当前页面指纹
   * @returns 探索建议段落文本
   */
  private buildExploreSection(fp: string): string {
    const unvisitedEdges = this.exploreGraph.suggestNextUnexplored(fp);
    if (unvisitedEdges.length === 0) {
      return `${WARM_LABEL_EXPLORE}: 当前页面无可探索的新方向`;
    }
    const uniqueTargets = new Set(
      unvisitedEdges.map((e) => e.to_fingerprint),
    );
    return `${WARM_LABEL_EXPLORE}: 还有 ${uniqueTargets.size} 个未访问的页面可达`;
  }

  /**
   * 构建相似页面经验段落。
   *
   * 遍历当前页面元素，查找同页面类型的已学习元素（来自其他页面），
   * 汇总其被操作后的跳转结果作为相似页面经验。
   *
   * @param currentPageDesc - 当前页面描述
   * @param pageType        - 当前页面类型
   * @param currentFp       - 当前页面指纹（用于排除本页元素）
   * @returns 相似经验段落文本
   */
  private buildSimilarSection(
    currentPageDesc: PageDescription,
    pageType: string,
    currentFp: string,
  ): string {
    const experiences: string[] = [];
    const seen = new Set<string>();

    const elementsToCheck = currentPageDesc.elements.slice(
      0,
      MAX_ELEMENTS_TO_CHECK,
    );

    for (const el of elementsToCheck) {
      const similar = this.elementSemanticStore.findSimilarElements(
        pageType,
        el.type,
        el.text,
      );
      for (const sim of similar) {
        // 排除当前页面的元素，只保留其他页面的经验
        if (sim.page_fingerprint === currentFp) continue;
        const lastAction = sim.action_history[sim.action_history.length - 1];
        if (!lastAction?.led_to_page_type) continue;
        const exp = `${sim.element_text}点击后会进入${lastAction.led_to_page_type}`;
        if (!seen.has(exp)) {
          seen.add(exp);
          experiences.push(exp);
        }
        if (experiences.length >= MAX_SIMILAR_EXPERIENCE_ITEMS) break;
      }
      if (experiences.length >= MAX_SIMILAR_EXPERIENCE_ITEMS) break;
    }

    if (experiences.length === 0) {
      return `${WARM_LABEL_SIMILAR}: 暂无相似页面经验`;
    }
    return `${WARM_LABEL_SIMILAR}: 其他${pageType}的${experiences.join('；')}`;
  }

  /**
   * 将四个段落组装为完整的温记忆文本。
   *
   * @param sections - 四个段落文本
   * @returns 完整温记忆文本
   */
  private composeWarmMemoryText(sections: {
    category: string;
    elements: string;
    explore: string;
    similar: string;
  }): string {
    return [
      WARM_MEMORY_HEADER,
      sections.category,
      sections.elements,
      sections.explore,
      sections.similar,
    ].join('\n');
  }

  // ===== SubTask 18.3: 上下文组装 =====

  /**
   * 简单 token 估算。
   *
   * 估算规则：
   * - 中文字符：每个 ≈ 2 token
   * - 英文单词：每个 ≈ 1.3 token
   * - 其他字符（数字、标点、空格等）：每个 ≈ 0.5 token
   *
   * @param text - 待估算的文本
   * @returns 估计的 token 数（向上取整）
   */
  estimateTokens(text: string): number {
    if (!text) return 0;
    const chineseChars = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
    const englishWords = (text.match(/[a-zA-Z]+/g) ?? []).length;
    const englishChars = (text.match(/[a-zA-Z]/g) ?? []).length;
    const otherChars = text.length - chineseChars - englishChars;
    return Math.ceil(chineseChars * 2 + englishWords * 1.3 + otherChars * 0.5);
  }

  /**
   * 按 token 预算组装 LLM 上下文。
   *
   * 策略：
   * 1. 先放入热记忆（必须包含）
   * 2. 剩余预算放入温记忆
   * 3. 温记忆超预算时按优先级截断：
   *    - 页面分类（最重要，尽量保留）
   *    - 已知元素语义
   *    - 探索建议
   *    - 相似页面经验（最次要，先截断）
   *
   * @param currentPageDesc - 当前页面描述
   * @param tokenBudget     - token 预算上限
   * @returns 组装后的上下文
   */
  assembleContext(
    currentPageDesc: PageDescription,
    tokenBudget: number,
  ): AssembledContext {
    const hotMemory = this.getHotMemory();
    const hotTokens = this.estimateTokens(hotMemory);

    const remainingBudget = Math.max(0, tokenBudget - hotTokens);

    const sections = this.buildWarmMemorySections(currentPageDesc);

    // 按优先级从高到低排列（索引越小越重要）
    const orderedSections = [
      sections.category, // 优先级 1（最重要）
      sections.elements, // 优先级 2
      sections.explore, // 优先级 3
      sections.similar, // 优先级 4（最次要，先截断）
    ];

    let warmMemory = '';
    let truncated = false;

    // 从全部段落开始，逐步移除最低优先级的段落，直到满足预算
    for (let keepCount = orderedSections.length; keepCount >= 1; keepCount--) {
      const candidateLines = [
        WARM_MEMORY_HEADER,
        ...orderedSections.slice(0, keepCount),
      ];
      const candidateText = candidateLines.join('\n');
      const candidateTokens = this.estimateTokens(candidateText);

      if (candidateTokens <= remainingBudget) {
        warmMemory = candidateText;
        truncated = keepCount < orderedSections.length;
        break;
      }
    }

    if (!warmMemory) {
      // 连最高优先级段落都无法放入预算，温记忆为空
      truncated = true;
      logger.debug(
        { remainingBudget, hotTokens },
        '温记忆因 token 预算不足被完全截断',
      );
    }

    const totalTokens = hotTokens + this.estimateTokens(warmMemory);

    if (truncated) {
      logger.debug(
        {
          hotTokens,
          warmTokens: this.estimateTokens(warmMemory),
          totalTokens,
          tokenBudget,
        },
        '上下文因 token 预算被截断',
      );
    }

    return {
      hot_memory: hotMemory,
      warm_memory: warmMemory,
      total_estimated_tokens: totalTokens,
      truncated,
    };
  }
}
