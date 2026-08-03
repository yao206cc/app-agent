import type { ExploreGraph, GraphEdge } from './explore-graph.js';
import type { PageClassifier } from './page-classifier.js';
import type { ElementSemanticStore } from './element-semantic.js';
import { logger } from '../logger.js';

// ===== SubTask 16.3: 探索阶段定义 =====

/**
 * 探索阶段。
 *
 * 根据当前步数占总步数的比例划分：
 * - cold_start: 前 30%，广度优先，快速覆盖入口
 * - stable: 中间 40%，深度优先，钻进业务路径
 * - mature: 后 30%，查漏补缺，寻找未访问节点
 */
export type ExplorePhase = 'cold_start' | 'stable' | 'mature';

/**
 * 阶段策略配置。
 *
 * 描述某个探索阶段应采用的策略参数，供决策引擎在生成候选动作、
 * 调整好奇心评分权重时参考。
 */
export interface PhaseStrategy {
  /** 探索阶段 */
  phase: ExplorePhase;
  /** 偏好的动作类型（按优先级排序，对应 CandidateActionType） */
  preferred_action_types: string[];
  /** novelty 权重（0-1，值越大越偏好新颖性） */
  novelty_weight: number;
  /** 是否深度优先（true=优先钻进，false=优先广度覆盖） */
  depth_first: boolean;
  /** 是否优先未访问节点 */
  explore_unvisited: boolean;
  /** 策略描述（供日志与调试使用） */
  description: string;
}

/**
 * 根据当前步数与总步数计算探索阶段。
 *
 * 阶段划分规则：
 * - ratio < 0.3 → cold_start（前 30%：广度优先）
 * - ratio < 0.7 → stable（中间 40%：深度优先）
 * - ratio >= 0.7 → mature（后 30%：查漏补缺）
 *
 * 当 maxSteps <= 0 时，视为无效输入，返回 cold_start。
 *
 * @param step - 当前步数（从 0 或 1 开始均可）
 * @param maxSteps - 最大步数
 * @returns 探索阶段
 */
export function getExplorePhase(step: number, maxSteps: number): ExplorePhase {
  if (maxSteps <= 0) {
    return 'cold_start';
  }
  const ratio = step / maxSteps;
  if (ratio < 0.3) return 'cold_start'; // 前 30%：广度优先
  if (ratio < 0.7) return 'stable'; // 中间 40%：深度优先
  return 'mature'; // 后 30%：查漏补缺
}

// ===== 辅助函数 =====

/**
 * 从页面指纹中提取页面类型。
 *
 * 指纹格式为 `${page_type}:${textHash}:${elementsCount}`（见 state-store.fingerprint），
 * 取第一个冒号前的部分即为页面类型。
 *
 * @param fingerprint - 页面指纹字符串
 * @returns 页面类型字符串
 */
function extractPageTypeFromFingerprint(fingerprint: string): string {
  const idx = fingerprint.indexOf(':');
  return idx === -1 ? fingerprint : fingerprint.slice(0, idx);
}

/**
 * 判断页面类型是否为「搜索页」。
 *
 * 判定规则：含"搜索"且不含"结果"。
 * 例如 "搜索页" → true，"搜索结果页" → false。
 *
 * @param pageType - 页面类型
 * @returns 是搜索页返回 true
 */
function isSearchPage(pageType: string): boolean {
  return pageType.includes('搜索') && !pageType.includes('结果');
}

/**
 * 判断页面类型是否为「搜索结果页」。
 *
 * 判定规则：含"搜索"且含"结果"。
 * 例如 "搜索结果页" → true，"搜索页" → false。
 *
 * @param pageType - 页面类型
 * @returns 是搜索结果页返回 true
 */
function isSearchResultPage(pageType: string): boolean {
  return pageType.includes('搜索') && pageType.includes('结果');
}

/**
 * 智能探索策略。
 *
 * 基于探索图谱（{@link ExploreGraph}）、页面分类器（{@link PageClassifier}）
 * 和元素语义库（{@link ElementSemanticStore}），提供以下探索策略：
 *
 * 1. **换搜索词策略**（SubTask 16.1）：
 *    - {@link suggestSearchVariation}：在搜索页检测是否可通过换词探索新结果页
 *    - {@link suggestBackToSearch}：在搜索结果页建议回到搜索页换词
 *
 * 2. **换入口策略**（SubTask 16.2）：
 *    - {@link suggestAlternativeEntry}：在元素语义库中查找未点击的相似入口
 *
 * 3. **探索阶段切换**（SubTask 16.3）：
 *    - {@link getPhaseStrategy}：获取指定阶段的策略配置
 *    - {@link getStrategyForStep}：根据步数获取策略配置
 *    - {@link suggestUnvisitedExploration}：mature 阶段查找未访问节点
 */
export class ExploreStrategy {
  /**
   * @param graph - 探索图谱，提供节点/边查询与路径规划
   * @param classifier - 页面分类器，用于将指纹映射到归纳后的分类
   * @param elementStore - 元素语义库（可选，用于换入口策略；未提供时
   *   {@link suggestAlternativeEntry} 将返回 shouldTry=false）
   */
  constructor(
    private readonly graph: ExploreGraph,
    private readonly classifier: PageClassifier,
    private readonly elementStore?: ElementSemanticStore,
  ) {}

  // ===== SubTask 16.1: 换搜索词策略 =====

  /**
   * 建议是否应换搜索词。
   *
   * 检测当前是否在搜索页（pageType 含"搜索"且不含"结果"），并检查图谱中
   * 从搜索页出发的边是否已探索多个不同的搜索结果页目标。如果结果页数量
   * 较少（≤1），建议换词探索新结果页。
   *
   * 检测目标页面类型时，优先使用页面分类器的归纳分类，回退到图谱节点的
   * 原始 page_type，使分类更鲁棒。
   *
   * @param currentFingerprint - 当前页面指纹
   * @param pageType - 当前页面类型（视觉模型原始输出或归纳分类）
   * @returns 建议结果
   */
  suggestSearchVariation(
    currentFingerprint: string,
    pageType: string,
  ): { shouldVary: boolean; reason: string } {
    // 非搜索页不触发
    if (!isSearchPage(pageType)) {
      return { shouldVary: false, reason: '当前不在搜索页' };
    }

    // 统计从搜索页出发、目标为搜索结果页的不同目标数
    const outEdges = this.graph.getEdgesFrom(currentFingerprint);
    const resultSetPages = new Set<string>();
    for (const edge of outEdges) {
      const targetNode = this.graph.getNode(edge.to_fingerprint);
      if (!targetNode) continue;
      // 优先使用分类器的归纳分类，回退到图谱节点的原始 page_type
      const category = this.classifier.classify(targetNode.fingerprint);
      const effectivePageType = category ?? targetNode.page_type;
      if (isSearchResultPage(effectivePageType)) {
        resultSetPages.add(edge.to_fingerprint);
      }
    }

    const resultCount = resultSetPages.size;
    // 只有少量结果页（≤1）时建议换词
    if (resultCount <= 1) {
      logger.debug(
        { currentFingerprint, pageType, resultCount },
        '建议换搜索词探索新结果页',
      );
      return { shouldVary: true, reason: '搜索页可通过换词探索新结果页' };
    }

    return {
      shouldVary: false,
      reason: `已探索 ${resultCount} 个搜索结果页，可继续深入当前结果`,
    };
  }

  /**
   * 建议是否应回到搜索页换词。
   *
   * 当前在搜索结果页时，检查图谱中是否存在搜索页节点，并使用
   * {@link ExploreGraph.findPath} 规划从当前页面回到搜索页的最短路径。
   * 如果路径可达，建议返回搜索页换词。
   *
   * @param currentFingerprint - 当前页面指纹
   * @returns 建议结果，shouldBack=true 时包含目标搜索页指纹
   */
  suggestBackToSearch(
    currentFingerprint: string,
  ): { shouldBack: boolean; targetFingerprint?: string; reason: string } {
    const currentNode = this.graph.getNode(currentFingerprint);
    if (!currentNode) {
      return { shouldBack: false, reason: '当前页面不在图谱中' };
    }

    // 优先使用分类器的归纳分类判断当前页面类型
    const currentCategory = this.classifier.classify(currentFingerprint);
    const currentPageType = currentCategory ?? currentNode.page_type;

    // 非搜索结果页不触发
    if (!isSearchResultPage(currentPageType)) {
      return { shouldBack: false, reason: '当前不在搜索结果页' };
    }

    // 查找图谱中的搜索页节点
    const allNodes = this.graph.getAllNodes();
    let searchPageFingerprint: string | undefined;
    for (const node of allNodes) {
      const category = this.classifier.classify(node.fingerprint);
      const effectivePageType = category ?? node.page_type;
      if (isSearchPage(effectivePageType)) {
        searchPageFingerprint = node.fingerprint;
        break;
      }
    }

    if (!searchPageFingerprint) {
      return { shouldBack: false, reason: '图谱中未找到搜索页节点' };
    }

    // 使用 findPath 规划路径，验证可达性
    const path = this.graph.findPath(currentFingerprint, searchPageFingerprint);
    if (!path) {
      return {
        shouldBack: false,
        reason: '无法找到从当前页面到搜索页的路径',
      };
    }

    logger.debug(
      {
        currentFingerprint,
        searchPageFingerprint,
        pathLength: path.length,
      },
      '建议回到搜索页换词',
    );

    return {
      shouldBack: true,
      targetFingerprint: searchPageFingerprint,
      reason: '建议回到搜索页换词探索新结果页',
    };
  }

  // ===== SubTask 16.2: 换入口策略 =====

  /**
   * 建议是否尝试替代入口。
   *
   * 在元素语义库中查找相同页面类型、相同元素类型的其他元素，
   * 如果存在未被点击过（action_history 为空）的相似元素，建议尝试。
   *
   * 典型场景：首页有两个"分类"入口（tab 和图标），点过一个后建议点另一个。
   *
   * 页面类型优先使用分类器的归纳分类，回退到从指纹提取的原始 page_type，
   * 使得不同指纹但同类页面上的元素也能匹配。
   *
   * @param currentFingerprint - 当前页面指纹
   * @param elementType - 元素类型（button/tab/card 等）
   * @param elementText - 当前元素的文本
   * @returns 建议结果，shouldTry=true 时包含替代元素的文本
   */
  suggestAlternativeEntry(
    currentFingerprint: string,
    elementType: string,
    elementText: string,
  ): {
    shouldTry: boolean;
    alternativeElementText?: string;
    reason: string;
  } {
    if (!this.elementStore) {
      return {
        shouldTry: false,
        reason: '元素语义库未配置，无法查找替代入口',
      };
    }

    // 优先使用分类器的归纳分类，回退到指纹中的原始 page_type
    const category = this.classifier.classify(currentFingerprint);
    const pageType = category ?? extractPageTypeFromFingerprint(currentFingerprint);

    const similarElements = this.elementStore.findSimilarElements(
      pageType,
      elementType,
      elementText,
    );

    // 查找文本不同且未被点击过（action_history 为空）的相似元素
    for (const el of similarElements) {
      if (el.element_text === elementText) continue; // 跳过当前元素自身
      if (el.action_history.length === 0) {
        logger.debug(
          {
            pageType,
            elementType,
            currentText: elementText,
            alternativeText: el.element_text,
          },
          '发现未点击的相似入口',
        );
        return {
          shouldTry: true,
          alternativeElementText: el.element_text,
          reason: `在${pageType}页发现未点击的相似${elementType}入口：${el.element_text}`,
        };
      }
    }

    return { shouldTry: false, reason: '未找到未点击的相似入口' };
  }

  // ===== SubTask 16.3: 探索阶段切换 =====

  /**
   * 获取指定探索阶段的策略配置。
   *
   * 各阶段策略：
   * - **cold_start**：广度优先，tab/入口优先，novelty 高权重（0.6），
   *   优先未访问节点，不深度钻进。
   * - **stable**：深度优先，钻进入口，novelty 低权重（0.3，侧重 info_gain），
   *   不强制优先未访问（允许在已知路径上深入）。
   * - **mature**：查漏补缺，找未访问节点，novelty 中等权重（0.4），
   *   优先未访问节点，包含 back 动作以便导航到未探索区域。
   *
   * @param phase - 探索阶段
   * @returns 阶段策略配置
   */
  getPhaseStrategy(phase: ExplorePhase): PhaseStrategy {
    switch (phase) {
      case 'cold_start':
        return {
          phase: 'cold_start',
          preferred_action_types: ['tap', 'input', 'swipe'],
          novelty_weight: 0.6,
          depth_first: false,
          explore_unvisited: true,
          description: '广度优先：tab/入口优先，novelty 高权重',
        };
      case 'stable':
        return {
          phase: 'stable',
          preferred_action_types: ['tap', 'input'],
          novelty_weight: 0.3,
          depth_first: true,
          explore_unvisited: false,
          description: '深度优先：钻进入口，info_gain 高权重',
        };
      case 'mature':
        return {
          phase: 'mature',
          preferred_action_types: ['tap', 'back', 'swipe'],
          novelty_weight: 0.4,
          depth_first: false,
          explore_unvisited: true,
          description: '查漏补缺：找未访问节点',
        };
    }
  }

  /**
   * 便捷方法：根据当前步数获取阶段策略。
   *
   * 组合 {@link getExplorePhase} 与 {@link getPhaseStrategy}，
   * 一步获取当前步数对应的策略配置。
   *
   * @param step - 当前步数
   * @param maxSteps - 最大步数
   * @returns 阶段策略配置
   */
  getStrategyForStep(step: number, maxSteps: number): PhaseStrategy {
    const phase = getExplorePhase(step, maxSteps);
    return this.getPhaseStrategy(phase);
  }

  /**
   * 建议未访问节点的探索方向（mature 阶段使用）。
   *
   * 从图谱查找当前页面可达的未访问节点，返回建议探索的边列表。
   * 「未访问」指目标节点的 fingerprint 不在图谱中，或存在但 visit_count === 0。
   *
   * @param currentFingerprint - 当前页面指纹
   * @returns 建议结果，hasUnvisited=true 时包含建议探索的边列表
   */
  suggestUnvisitedExploration(
    currentFingerprint: string,
  ): { hasUnvisited: boolean; suggestions: GraphEdge[]; reason: string } {
    const suggestions = this.graph.getUnvisitedTargets(currentFingerprint);

    if (suggestions.length === 0) {
      return {
        hasUnvisited: false,
        suggestions: [],
        reason: '当前页面无可达的未访问节点',
      };
    }

    logger.debug(
      { currentFingerprint, count: suggestions.length },
      '发现可达的未访问节点',
    );

    return {
      hasUnvisited: true,
      suggestions,
      reason: `发现 ${suggestions.length} 个可达的未访问目标`,
    };
  }
}
