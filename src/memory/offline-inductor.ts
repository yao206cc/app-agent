import type OpenAI from 'openai';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import type { LLMClient } from '../llm/client.js';
import type { SQLiteDatabase } from '../storage/sqlite.js';
import type { ExploreGraph, GraphEdge, GraphNode } from './explore-graph.js';
import type { ElementSemanticStore } from './element-semantic.js';
import type { PageClassifier } from './page-classifier.js';
import type { CoverageStats } from './coverage-stats.js';
import { logger } from '../logger.js';

/**
 * 离线归纳报告。
 *
 * 描述一次离线归纳运行的产物与耗时，供上层决策与日志记录使用。
 */
export interface InductionReport {
  /** 归纳完成时间戳（毫秒） */
  timestamp: number;
  /** 本次新学习的元素语义数 */
  element_semantics_learned: number;
  /** 归纳后页面分类体系中的分类数 */
  page_categories_inducted: number;
  /** 探索图谱中的节点数 */
  graph_nodes: number;
  /** 探索图谱中的边数 */
  graph_edges: number;
  /** 归纳过程中收集到的错误信息 */
  errors: string[];
  /** 归纳总耗时（毫秒） */
  duration_ms: number;
}

/**
 * 功能模块。
 *
 * 表示一组相互关联的页面所构成的功能聚类，由 LLM 对连通子图归纳得出。
 */
export interface FunctionalModule {
  /** 功能模块名称（如 "商品浏览与搜索"） */
  module_name: string;
  /** 功能模块描述 */
  description: string;
  /** 该模块包含的页面指纹列表 */
  page_fingerprints: string[];
  /** 该模块包含的页面类型列表（去重） */
  page_types: string[];
}

/** LLM 功能模块识别响应结构。 */
interface ModuleLLMResponse {
  /** 功能模块名称 */
  module_name: string;
  /** 功能模块描述 */
  description: string;
  /** LLM 回传的页面名称列表（仅供参考，指纹以实际连通分量为准） */
  pages: string[];
}

/** 功能模块 prompt 中页面列表的最大展示数量。 */
const MAX_NODES_IN_MODULE_PROMPT = 40;
/** 功能模块 prompt 中跳转关系的最大展示数量。 */
const MAX_EDGES_IN_MODULE_PROMPT = 40;
/** 触发功能模块识别的最小连通分量节点数（单节点不构成模块）。 */
const MIN_NODES_FOR_MODULE = 2;

/**
 * 将未知错误转换为可读字符串。
 *
 * @param err - 任意错误对象
 * @returns 错误描述字符串
 */
function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/**
 * 离线归纳器。
 *
 * 在探索结束后执行归纳任务，整合一二期已实现的记忆组件：
 * - 调用 {@link ElementSemanticStore.learnSemanticRoles} 归纳元素语义角色
 * - 调用 {@link PageClassifier.inductCategories} 归纳页面分类体系
 * - 持久化图谱、元素语义、页面分类到 SQLite
 * - 基于探索图谱识别功能模块聚类
 * - 生成 app 全景报告（Markdown）
 *
 * 每个步骤独立 try-catch，单个失败不中断整体流程。
 *
 * 典型用法：
 * 1. 探索结束后构造 OfflineInductor，调用 `runInduction()` 完成归纳与持久化；
 * 2. 调用 `identifyFunctionalModules()` 识别功能模块（结果会缓存供报告使用）；
 * 3. 调用 `generatePanoramaReport(coverageStats)` 生成全景报告；
 * 4. 调用 `saveReport(report, path)` 落盘。
 */
export class OfflineInductor {
  /** 探索图谱 */
  private graph: ExploreGraph;
  /** 元素语义库 */
  private elementStore: ElementSemanticStore;
  /** 页面分类器 */
  private classifier: PageClassifier;
  /** LLM 客户端 */
  private llmClient: LLMClient;
  /** SQLite 数据库 */
  private db: SQLiteDatabase;
  /** 缓存的功能模块（由 identifyFunctionalModules 填充，供 generatePanoramaReport 使用）。 */
  private cachedFunctionalModules: FunctionalModule[] = [];

  /**
   * @param graph         - 探索图谱实例
   * @param elementStore  - 元素语义库实例
   * @param classifier    - 页面分类器实例
   * @param llmClient     - LLM 客户端实例
   * @param db            - SQLite 数据库实例（需已调用 init()）
   */
  constructor(
    graph: ExploreGraph,
    elementStore: ElementSemanticStore,
    classifier: PageClassifier,
    llmClient: LLMClient,
    db: SQLiteDatabase,
  ) {
    this.graph = graph;
    this.elementStore = elementStore;
    this.classifier = classifier;
    this.llmClient = llmClient;
    this.db = db;
  }

  // ===== SubTask 26.1: 探索结束后跑归纳 =====

  /**
   * 离线归纳主流程。
   *
   * 执行步骤：
   * 1. 归纳元素语义角色（{@link ElementSemanticStore.learnSemanticRoles}）
   * 2. 收集页面分类记录并归纳页面分类（{@link PageClassifier.inductCategories}）
   * 3. 持久化图谱、元素语义、页面分类到 SQLite
   *
   * 每个步骤独立 try-catch，单个失败不中断整体流程，错误收集到返回报告的 errors 字段。
   *
   * @returns 归纳报告
   */
  async runInduction(): Promise<InductionReport> {
    const startTime = Date.now();
    const errors: string[] = [];
    let elementSemanticsLearned = 0;
    let pageCategoriesInducted = 0;

    // 步骤 1：归纳元素语义
    try {
      const unlearnedBefore = this.elementStore.getUnlearnedElements().length;
      await this.elementStore.learnSemanticRoles(this.llmClient);
      const unlearnedAfter = this.elementStore.getUnlearnedElements().length;
      elementSemanticsLearned = Math.max(0, unlearnedBefore - unlearnedAfter);
      logger.info(
        { learned: elementSemanticsLearned },
        '元素语义归纳完成',
      );
    } catch (err) {
      const msg = `元素语义归纳失败: ${formatError(err)}`;
      errors.push(msg);
      logger.error({ err }, msg);
    }

    // 步骤 2：归纳页面分类
    try {
      const records = this.db.loadPageClassifications();
      await this.classifier.inductCategories(this.llmClient, records);
      pageCategoriesInducted = this.classifier.getAllCategories().length;
      logger.info(
        { inducted: pageCategoriesInducted },
        '页面分类归纳完成',
      );
    } catch (err) {
      const msg = `页面分类归纳失败: ${formatError(err)}`;
      errors.push(msg);
      logger.error({ err }, msg);
    }

    // 步骤 3：持久化所有记忆到 SQLite
    try {
      this.graph.persist(this.db);
    } catch (err) {
      const msg = `图谱持久化失败: ${formatError(err)}`;
      errors.push(msg);
      logger.error({ err }, msg);
    }
    try {
      this.elementStore.persist(this.db);
    } catch (err) {
      const msg = `元素语义持久化失败: ${formatError(err)}`;
      errors.push(msg);
      logger.error({ err }, msg);
    }
    try {
      this.classifier.persist(this.db);
    } catch (err) {
      const msg = `页面分类持久化失败: ${formatError(err)}`;
      errors.push(msg);
      logger.error({ err }, msg);
    }

    const report: InductionReport = {
      timestamp: Date.now(),
      element_semantics_learned: elementSemanticsLearned,
      page_categories_inducted: pageCategoriesInducted,
      graph_nodes: this.graph.getNodeCount(),
      graph_edges: this.graph.getEdgeCount(),
      errors,
      duration_ms: Date.now() - startTime,
    };

    logger.info({ report }, '离线归纳完成');
    return report;
  }

  // ===== SubTask 26.2: 识别功能模块聚类 =====

  /**
   * 识别「功能模块」聚类。
   *
   * 流程：
   * 1. 将探索图谱节点按无向连通性分组（连通分量）；
   * 2. 对每个节点数 >= 2 的连通分量，构建页面列表与跳转关系，
   *    提交 LLM 判断「这是什么功能模块」；
   * 3. 将 LLM 返回的模块名与描述与实际连通分量的指纹/页面类型组装为 FunctionalModule。
   *
   * 结果会缓存到内部（{@link cachedFunctionalModules}），供 {@link generatePanoramaReport} 使用。
   * 单个分量识别失败不中断整体，错误记录到日志。
   *
   * @returns 功能模块数组
   */
  async identifyFunctionalModules(): Promise<FunctionalModule[]> {
    const components = this.findConnectedComponents();
    const allEdges = this.graph.getAllEdges();
    const modules: FunctionalModule[] = [];

    for (const component of components) {
      if (component.length < MIN_NODES_FOR_MODULE) {
        // 单节点不构成功能模块，跳过
        continue;
      }
      const componentFingerprints = new Set(
        component.map((n) => n.fingerprint),
      );
      const componentEdges = allEdges.filter(
        (e) =>
          componentFingerprints.has(e.from_fingerprint) &&
          componentFingerprints.has(e.to_fingerprint),
      );
      try {
        const module = await this.identifyModuleForComponent(
          component,
          componentEdges,
        );
        if (module) {
          modules.push(module);
        }
      } catch (err) {
        logger.error(
          { err, componentSize: component.length },
          '功能模块识别失败',
        );
      }
    }

    this.cachedFunctionalModules = modules;
    logger.info({ count: modules.length }, '功能模块识别完成');
    return modules;
  }

  /**
   * 对单个连通分量调用 LLM 识别功能模块。
   *
   * @param component - 连通分量节点列表
   * @param edges     - 该分量内的边列表
   * @returns 功能模块；LLM 返回无效时返回 null
   */
  private async identifyModuleForComponent(
    component: GraphNode[],
    edges: GraphEdge[],
  ): Promise<FunctionalModule | null> {
    const prompt = this.buildModulePrompt(component, edges);
    const messages: OpenAI.ChatCompletionMessageParam[] = [
      {
        role: 'system',
        content:
          '你是一个移动 app 分析专家。请严格按照用户指令的 JSON schema 输出，不要输出多余内容。',
      },
      { role: 'user', content: prompt },
    ];

    const response =
      await this.llmClient.chatForJSON<ModuleLLMResponse>(messages);
    return this.buildFunctionalModule(component, response);
  }

  /**
   * 构建功能模块识别 prompt。
   *
   * @param component - 连通分量节点列表
   * @param edges     - 该分量内的边列表
   * @returns 组装完成的 prompt 文本
   */
  private buildModulePrompt(
    component: GraphNode[],
    edges: GraphEdge[],
  ): string {
    const nodeList = component
      .slice(0, MAX_NODES_IN_MODULE_PROMPT)
      .map(
        (n, i) => `${i + 1}. ${n.page_type}（访问 ${n.visit_count} 次）`,
      )
      .join('\n');
    const moreNodes =
      component.length > MAX_NODES_IN_MODULE_PROMPT
        ? `\n（及其它 ${component.length - MAX_NODES_IN_MODULE_PROMPT} 个页面）`
        : '';

    const edgeLines = edges
      .slice(0, MAX_EDGES_IN_MODULE_PROMPT)
      .map(
        (e) =>
          `${this.pageTypeOf(e.from_fingerprint)} → ${this.pageTypeOf(e.to_fingerprint)}（${e.action}）`,
      )
      .join('\n');
    const moreEdges =
      edges.length > MAX_EDGES_IN_MODULE_PROMPT
        ? `\n（及其它 ${edges.length - MAX_EDGES_IN_MODULE_PROMPT} 条跳转）`
        : '';
    const edgeSection =
      edgeLines.length > 0
        ? `${edgeLines}${moreEdges}`
        : '（组件内无直接跳转关系）';

    return `你是一个移动 app 分析专家。以下是一组相互关联的页面，请判断它们属于什么功能模块。

页面列表：
${nodeList}${moreNodes}

跳转关系：
${edgeSection}

输出 JSON:
{"module_name": "商品浏览与搜索", "description": "用户搜索和浏览商品的核心流程", "pages": ["首页","搜索页","搜索结果页","商品详情页"]}`;
  }

  /**
   * 将 LLM 响应与连通分量数据组装为 FunctionalModule。
   *
   * page_fingerprints 与 page_types 以实际连通分量为准（保证完整且准确），
   * module_name 与 description 来自 LLM。
   *
   * @param component - 连通分量节点列表
   * @param response  - LLM 响应
   * @returns 功能模块；module_name 缺失时返回 null
   */
  private buildFunctionalModule(
    component: GraphNode[],
    response: ModuleLLMResponse,
  ): FunctionalModule | null {
    if (!response || typeof response !== 'object') {
      return null;
    }
    const moduleName =
      typeof response.module_name === 'string' ? response.module_name : '';
    const description =
      typeof response.description === 'string' ? response.description : '';
    if (!moduleName) {
      return null;
    }

    const pageFingerprints = component.map((n) => n.fingerprint);
    const pageTypes = Array.from(
      new Set(component.map((n) => n.page_type)),
    );

    return {
      module_name: moduleName,
      description,
      page_fingerprints: pageFingerprints,
      page_types: pageTypes,
    };
  }

  /**
   * 获取指定指纹对应的页面类型。
   *
   * @param fingerprint - 页面指纹
   * @returns 页面类型；节点不存在返回 "未访问"
   */
  private pageTypeOf(fingerprint: string): string {
    const node = this.graph.getNode(fingerprint);
    return node?.page_type ?? '未访问';
  }

  /**
   * 基于无向连通性将图谱节点分组为连通分量。
   *
   * 仅考虑图谱中已存在的节点（{@link ExploreGraph.getAllNodes}），
   * 边双向连接两个已存在节点时计入邻接关系。
   * 使用 BFS 遍历每个未访问节点，收集其所在连通分量。
   *
   * @returns 连通分量列表（每个分量为 GraphNode 数组）
   */
  private findConnectedComponents(): GraphNode[][] {
    const nodes = this.graph.getAllNodes();
    const edges = this.graph.getAllEdges();
    const nodeFingerprints = new Set(nodes.map((n) => n.fingerprint));

    const adjacency = new Map<string, Set<string>>();
    for (const node of nodes) {
      adjacency.set(node.fingerprint, new Set());
    }
    for (const edge of edges) {
      if (
        nodeFingerprints.has(edge.from_fingerprint) &&
        nodeFingerprints.has(edge.to_fingerprint)
      ) {
        adjacency.get(edge.from_fingerprint)!.add(edge.to_fingerprint);
        adjacency.get(edge.to_fingerprint)!.add(edge.from_fingerprint);
      }
    }

    const visited = new Set<string>();
    const components: GraphNode[][] = [];
    const nodeMap = new Map(
      nodes.map((n) => [n.fingerprint, n] as const),
    );

    for (const node of nodes) {
      if (visited.has(node.fingerprint)) {
        continue;
      }
      const component: GraphNode[] = [];
      const queue: string[] = [node.fingerprint];
      visited.add(node.fingerprint);
      while (queue.length > 0) {
        const fp = queue.shift() as string;
        const n = nodeMap.get(fp);
        if (n) {
          component.push(n);
        }
        const neighbors = adjacency.get(fp);
        if (neighbors) {
          for (const neighbor of neighbors) {
            if (!visited.has(neighbor)) {
              visited.add(neighbor);
              queue.push(neighbor);
            }
          }
        }
      }
      components.push(component);
    }

    return components;
  }

  // ===== SubTask 26.3: 生成 app 全景报告 =====

  /**
   * 生成 Markdown 格式的 app 全景报告。
   *
   * 整合以下内容：
   * 1. 探索覆盖率（来自传入的 CoverageStats）
   * 2. 页面分类体系（来自 PageClassifier）
   * 3. 功能模块（来自缓存的 identifyFunctionalModules 结果）
   * 4. 元素语义统计（来自 SQLite element_knowledge 表）
   * 5. 探索图谱可视化（Mermaid，来自 CoverageStats.generateMermaidGraph）
   *
   * 若未先调用 {@link identifyFunctionalModules}，功能模块章节会提示无数据。
   *
   * @param coverageStats - 覆盖率统计实例
   * @returns 完整 Markdown 报告字符串
   */
  generatePanoramaReport(coverageStats: CoverageStats): string {
    const lines: string[] = [];
    lines.push('# App 全景报告');
    lines.push('');
    lines.push(`生成时间: ${new Date().toISOString()}`);
    lines.push('');

    this.appendCoverageSection(lines, coverageStats);
    this.appendCategorySection(lines);
    this.appendFunctionalModuleSection(lines);
    this.appendElementSemanticSection(lines);
    this.appendGraphVisualizationSection(lines, coverageStats);

    return lines.join('\n');
  }

  /**
   * 追加探索覆盖率章节。
   *
   * @param lines        - 报告行数组（会被原地修改）
   * @param coverageStats - 覆盖率统计实例
   */
  private appendCoverageSection(
    lines: string[],
    coverageStats: CoverageStats,
  ): void {
    const coverage = coverageStats.getCoverage();
    const byType = coverageStats.getCoverageByPageType();

    lines.push('## 1. 探索覆盖率');
    lines.push('');
    lines.push(`- 总节点数: ${coverage.total_discovered_nodes}`);
    lines.push(`- 已访问节点: ${coverage.visited_nodes}`);
    lines.push(`- 未访问但可达: ${coverage.unvisited_reachable}`);
    lines.push(
      `- 节点覆盖率: ${(coverage.coverage_rate * 100).toFixed(2)}%`,
    );
    lines.push(
      `- 边覆盖率: ${(coverage.edge_coverage_rate * 100).toFixed(2)}%`,
    );
    lines.push(`- 探索阶段: ${coverage.phase}`);
    lines.push('');
    lines.push('### 按页面类型分布');
    lines.push('');
    lines.push('| 页面类型 | 总数 | 已访问 | 覆盖率 |');
    lines.push('| --- | --- | --- | --- |');
    if (byType.length === 0) {
      lines.push('| 暂无数据 | - | - | - |');
    } else {
      for (const item of byType) {
        lines.push(
          `| ${item.page_type} | ${item.total} | ${item.visited} | ${(item.rate * 100).toFixed(2)}% |`,
        );
      }
    }
    lines.push('');
  }

  /**
   * 追加页面分类体系章节。
   *
   * @param lines - 报告行数组（会被原地修改）
   */
  private appendCategorySection(lines: string[]): void {
    const categories = this.classifier.getAllCategories();
    const stats = this.classifier.getStats();

    lines.push('## 2. 页面分类体系');
    lines.push('');
    lines.push(`- 分类总数: ${stats.totalCategories}`);
    lines.push(`- 已分类页面数: ${stats.totalPages}`);
    lines.push('');
    lines.push('### 分类分布');
    lines.push('');
    lines.push('| 分类 | 页面数 | 描述 | 典型特征 |');
    lines.push('| --- | --- | --- | --- |');
    if (categories.length === 0) {
      lines.push('| 暂无分类 | - | - | - |');
    } else {
      for (const cat of categories) {
        const features = cat.typical_features.join('、') || '-';
        const desc = cat.description || '-';
        lines.push(
          `| ${cat.category} | ${stats.categoryDistribution[cat.category] ?? 0} | ${desc} | ${features} |`,
        );
      }
    }
    lines.push('');
  }

  /**
   * 追加功能模块章节。
   *
   * @param lines - 报告行数组（会被原地修改）
   */
  private appendFunctionalModuleSection(lines: string[]): void {
    const modules = this.cachedFunctionalModules;
    lines.push('## 3. 功能模块');
    lines.push('');
    if (modules.length === 0) {
      lines.push('暂无功能模块数据（请先调用 identifyFunctionalModules）。');
      lines.push('');
      return;
    }
    lines.push(`共识别 ${modules.length} 个功能模块：`);
    lines.push('');
    modules.forEach((m, idx) => {
      lines.push(`### ${idx + 1}. ${m.module_name}`);
      lines.push('');
      lines.push(`- 描述: ${m.description || '-'}`);
      lines.push(`- 页面类型: ${m.page_types.join('、') || '-'}`);
      lines.push(`- 页面指纹数: ${m.page_fingerprints.length}`);
      lines.push('');
    });
  }

  /**
   * 追加元素语义统计章节。
   *
   * @param lines - 报告行数组（会被原地修改）
   */
  private appendElementSemanticSection(lines: string[]): void {
    const stats = this.queryElementStats();
    lines.push('## 4. 元素语义统计');
    lines.push('');
    lines.push(`- 元素总数: ${stats.total}`);
    lines.push(`- 已学习语义: ${stats.learned}`);
    lines.push(`- 未学习语义: ${stats.unlearned}`);
    lines.push(
      `- 学习率: ${stats.total > 0 ? ((stats.learned / stats.total) * 100).toFixed(2) : '0.00'}%`,
    );
    lines.push('');
  }

  /**
   * 追加探索图谱可视化章节（Mermaid）。
   *
   * @param lines        - 报告行数组（会被原地修改）
   * @param coverageStats - 覆盖率统计实例
   */
  private appendGraphVisualizationSection(
    lines: string[],
    coverageStats: CoverageStats,
  ): void {
    lines.push('## 5. 探索图谱可视化');
    lines.push('');
    lines.push('```mermaid');
    lines.push(coverageStats.generateMermaidGraph());
    lines.push('```');
    lines.push('');
  }

  /**
   * 查询元素语义统计信息。
   *
   * 优先从 SQLite element_knowledge 表查询（离线分析的数据源），
   * 查询失败时回退到内存中未学习元素计数，保证报告可生成。
   *
   * @returns 元素总数、已学习数、未学习数
   */
  private queryElementStats(): {
    total: number;
    learned: number;
    unlearned: number;
  } {
    try {
      const database = this.db.getDatabase();
      const totalRow = database
        .prepare('SELECT COUNT(*) AS c FROM element_knowledge')
        .get() as { c: number } | undefined;
      const learnedRow = database
        .prepare(
          'SELECT COUNT(*) AS c FROM element_knowledge WHERE learned = 1',
        )
        .get() as { c: number } | undefined;
      const total = totalRow?.c ?? 0;
      const learned = learnedRow?.c ?? 0;
      return { total, learned, unlearned: Math.max(0, total - learned) };
    } catch (err) {
      logger.warn(
        { err },
        '查询元素语义统计失败，回退到内存未学习计数',
      );
      const unlearned = this.elementStore.getUnlearnedElements().length;
      return { total: unlearned, learned: 0, unlearned };
    }
  }

  /**
   * 保存报告到文件。
   *
   * 若父目录不存在会自动递归创建。
   *
   * @param report     - 报告内容字符串
   * @param outputPath - 输出文件路径
   */
  async saveReport(report: string, outputPath: string): Promise<void> {
    const dir = path.dirname(outputPath);
    await fsPromises.mkdir(dir, { recursive: true });
    await fsPromises.writeFile(outputPath, report, 'utf-8');
    logger.info(
      { outputPath, size: report.length },
      '全景报告已保存',
    );
  }
}
