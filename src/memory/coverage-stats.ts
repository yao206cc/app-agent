import type { ExploreGraph } from './explore-graph.js';
import { logger } from '../logger.js';

/**
 * 探索覆盖率报告。
 *
 * 描述当前探索图谱的节点/边覆盖情况与探索阶段。
 */
export interface CoverageReport {
  /** 图谱中总节点数 */
  total_discovered_nodes: number;
  /** 已访问节点数（visit_count > 0） */
  visited_nodes: number;
  /** 从已访问节点出发可达但未访问的节点数 */
  unvisited_reachable: number;
  /** 覆盖率 = visited / total */
  coverage_rate: number;
  /** 边覆盖率 = 已遍历边 / 总边数 */
  edge_coverage_rate: number;
  /** 基于覆盖率的阶段判断 */
  phase: 'cold_start' | 'stable' | 'mature';
}

/**
 * 按页面类型分组的覆盖率统计项。
 */
export interface PageTypeCoverage {
  /** 页面类型 */
  page_type: string;
  /** 该类型总节点数 */
  total: number;
  /** 该类型已访问节点数 */
  visited: number;
  /** 覆盖率 = visited / total */
  rate: number;
}

/** cold_start 阶段的覆盖率上限（< 此值视为冷启动） */
const COLD_START_THRESHOLD = 0.3;
/** mature 阶段的覆盖率下限（>= 此值视为成熟期） */
const MATURE_THRESHOLD = 0.7;

/** Markdown 报告中最近展示的边数量 */
const RECENT_EDGE_LIMIT = 10;

/**
 * 探索覆盖率统计。
 *
 * 基于 {@link ExploreGraph} 提供覆盖率计算、探索报告生成与图谱可视化能力，
 * 用于评估探索完成度、查漏补缺、生成可读报告与可视化产物。
 *
 * 典型用法：
 * 1. `getCoverage()` 获取覆盖率概览；
 * 2. `getCoverageByPageType()` 按页面类型分组查看覆盖情况；
 * 3. `generateReport()` / `generateJSONReport()` 生成探索报告；
 * 4. `generateMermaidGraph()` / `generateJSONGraph()` 生成可视化图谱。
 */
export class CoverageStats {
  /** 关联的探索图谱 */
  private graph: ExploreGraph;

  /**
   * @param graph - 探索图谱实例
   */
  constructor(graph: ExploreGraph) {
    this.graph = graph;
  }

  // ===== SubTask 17.1: 基于图谱计算覆盖率 =====

  /**
   * 计算覆盖率报告。
   *
   * - `total_discovered_nodes`：图谱节点总数
   * - `visited_nodes`：`visit_count > 0` 的节点数
   * - `unvisited_reachable`：从已访问节点 BFS 可达但未访问的节点数
   * - `coverage_rate`：`visited / total`（total 为 0 时返回 0）
   * - `edge_coverage_rate`：`traversal_count > 0` 的边 / 总边数（总边数为 0 时返回 0）
   * - `phase`：`coverage_rate < 0.3` → `cold_start`；`< 0.7` → `stable`；否则 `mature`
   *
   * @returns 覆盖率报告
   */
  getCoverage(): CoverageReport {
    const nodes = this.graph.getAllNodes();
    const edges = this.graph.getAllEdges();

    const total = nodes.length;
    const visited = nodes.filter((n) => n.visit_count > 0).length;
    const unvisitedReachable = this.computeUnvisitedReachableSet().size;

    const coverageRate = total > 0 ? visited / total : 0;
    const traversedEdges = edges.filter(
      (e) => e.traversal_count > 0,
    ).length;
    const edgeCoverageRate =
      edges.length > 0 ? traversedEdges / edges.length : 0;

    const phase: CoverageReport['phase'] = this.derivePhase(coverageRate);

    return {
      total_discovered_nodes: total,
      visited_nodes: visited,
      unvisited_reachable: unvisitedReachable,
      coverage_rate: coverageRate,
      edge_coverage_rate: edgeCoverageRate,
      phase,
    };
  }

  /**
   * 按页面类型分组统计覆盖率。
   *
   * 仅统计图谱中已存在的节点（不包括仅在边目标中出现的未访问指纹，
   * 因其 `page_type` 未知）。结果按总数降序排列，便于阅读。
   *
   * @returns 按页面类型分组的覆盖率数组
   */
  getCoverageByPageType(): PageTypeCoverage[] {
    const nodes = this.graph.getAllNodes();
    const groups = new Map<string, { total: number; visited: number }>();

    for (const node of nodes) {
      const g = groups.get(node.page_type) ?? { total: 0, visited: 0 };
      g.total += 1;
      if (node.visit_count > 0) {
        g.visited += 1;
      }
      groups.set(node.page_type, g);
    }

    const result: PageTypeCoverage[] = [];
    for (const [page_type, g] of groups) {
      result.push({
        page_type,
        total: g.total,
        visited: g.visited,
        rate: g.total > 0 ? g.visited / g.total : 0,
      });
    }

    result.sort((a, b) => b.total - a.total);
    return result;
  }

  // ===== SubTask 17.2: 生成探索报告 =====

  /**
   * 生成 Markdown 格式的探索报告。
   *
   * 包含以下章节：
   * - 总览（总节点 / 已访问 / 覆盖率 / 阶段）
   * - 按页面类型分布（表格）
   * - 已访问的页面列表（page_type + visit_count）
   * - 未访问但可达的页面（查漏补缺提示）
   * - 探索路径摘要（最近 10 条边）
   *
   * @returns Markdown 报告字符串
   */
  generateReport(): string {
    const coverage = this.getCoverage();
    const byType = this.getCoverageByPageType();
    const nodes = this.graph.getAllNodes();
    const edges = this.graph.getAllEdges();
    const unvisitedReachable = this.computeUnvisitedReachableSet();

    const lines: string[] = [];

    // ---- 总览 ----
    lines.push('# 探索覆盖率报告');
    lines.push('');
    lines.push('## 总览');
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
    lines.push(`- 总边数: ${edges.length}`);
    lines.push(`- 探索阶段: ${coverage.phase}`);
    lines.push('');

    // ---- 按页面类型分布 ----
    lines.push('## 按页面类型分布');
    lines.push('');
    lines.push('| 页面类型 | 总数 | 已访问 | 覆盖率 |');
    lines.push('| --- | --- | --- | --- |');
    for (const item of byType) {
      lines.push(
        `| ${item.page_type} | ${item.total} | ${item.visited} | ${(
          item.rate * 100
        ).toFixed(2)}% |`,
      );
    }
    lines.push('');

    // ---- 已访问的页面列表 ----
    lines.push('## 已访问的页面');
    lines.push('');
    lines.push('| 页面类型 | 访问次数 | 首次访问步数 |');
    lines.push('| --- | --- | --- |');
    const visitedNodes = nodes
      .filter((n) => n.visit_count > 0)
      .sort((a, b) => b.visit_count - a.visit_count);
    if (visitedNodes.length === 0) {
      lines.push('| 暂无已访问页面 | - | - |');
    } else {
      for (const node of visitedNodes) {
        lines.push(
          `| ${node.page_type} | ${node.visit_count} | ${node.first_seen_step} |`,
        );
      }
    }
    lines.push('');

    // ---- 未访问但可达 ----
    lines.push('## 未访问但可达的页面（查漏补缺）');
    lines.push('');
    if (unvisitedReachable.size === 0) {
      lines.push('暂无未访问的可达页面。');
    } else {
      lines.push('| 目标指纹 | 来源页面类型 | 触发动作 |');
      lines.push('| --- | --- | --- |');
      for (const fp of unvisitedReachable) {
        const inEdges = this.graph.getEdgesTo(fp);
        if (inEdges.length === 0) {
          lines.push(`| ${fp} | 未知 | 未知 |`);
          continue;
        }
        for (const e of inEdges) {
          const fromNode = this.graph.getNode(e.from_fingerprint);
          const fromType = fromNode?.page_type ?? '未知';
          lines.push(`| ${fp} | ${fromType} | ${e.action} |`);
        }
      }
    }
    lines.push('');

    // ---- 探索路径摘要（最近 10 条边）----
    lines.push(`## 探索路径摘要（最近 ${RECENT_EDGE_LIMIT} 条边）`);
    lines.push('');
    const recentEdges = [...edges]
      .sort((a, b) => b.first_traversed_step - a.first_traversed_step)
      .slice(0, RECENT_EDGE_LIMIT);
    if (recentEdges.length === 0) {
      lines.push('暂无探索路径数据。');
    } else {
      lines.push('| 步数 | 来源页面 | 动作 | 目标页面 | 穿越次数 |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const e of recentEdges) {
        const fromNode = this.graph.getNode(e.from_fingerprint);
        const toNode = this.graph.getNode(e.to_fingerprint);
        const fromType = fromNode?.page_type ?? '未访问';
        const toType = toNode?.page_type ?? '未访问';
        lines.push(
          `| ${e.first_traversed_step} | ${fromType} | ${e.action} | ${toType} | ${e.traversal_count} |`,
        );
      }
    }
    lines.push('');

    logger.info(
      {
        total: coverage.total_discovered_nodes,
        visited: coverage.visited_nodes,
        phase: coverage.phase,
      },
      'Coverage report generated',
    );

    return lines.join('\n');
  }

  /**
   * 生成结构化 JSON 报告（供程序消费）。
   *
   * @returns JSON 报告对象，包含覆盖率、按页面类型分组、已访问页面、
   * 未访问可达页面、最近探索边等字段
   */
  generateJSONReport(): object {
    const coverage = this.getCoverage();
    const byType = this.getCoverageByPageType();
    const nodes = this.graph.getAllNodes();
    const edges = this.graph.getAllEdges();
    const unvisitedReachable = this.computeUnvisitedReachableSet();

    const visitedPages = nodes
      .filter((n) => n.visit_count > 0)
      .sort((a, b) => b.visit_count - a.visit_count)
      .map((n) => ({
        fingerprint: n.fingerprint,
        page_type: n.page_type,
        visit_count: n.visit_count,
        first_seen_step: n.first_seen_step,
      }));

    const unvisitedReachableDetails = Array.from(unvisitedReachable).map(
      (fp) => {
        const inEdges = this.graph.getEdgesTo(fp);
        return {
          fingerprint: fp,
          incoming_edges: inEdges.map((e) => ({
            from_fingerprint: e.from_fingerprint,
            from_page_type:
              this.graph.getNode(e.from_fingerprint)?.page_type ?? '未知',
            action: e.action,
            action_type: e.action_type,
          })),
        };
      },
    );

    const recentEdges = [...edges]
      .sort((a, b) => b.first_traversed_step - a.first_traversed_step)
      .slice(0, RECENT_EDGE_LIMIT)
      .map((e) => ({
        from_fingerprint: e.from_fingerprint,
        from_page_type:
          this.graph.getNode(e.from_fingerprint)?.page_type ?? '未访问',
        to_fingerprint: e.to_fingerprint,
        to_page_type:
          this.graph.getNode(e.to_fingerprint)?.page_type ?? '未访问',
        action: e.action,
        action_type: e.action_type,
        first_traversed_step: e.first_traversed_step,
        traversal_count: e.traversal_count,
      }));

    return {
      coverage,
      by_page_type: byType,
      visited_pages: visitedPages,
      unvisited_reachable: unvisitedReachableDetails,
      recent_edges: recentEdges,
      generated_at: new Date().toISOString(),
    };
  }

  // ===== SubTask 17.3: 可视化探索图谱 =====

  /**
   * 生成 Mermaid 格式的图谱可视化代码。
   *
   * - 节点用 `page_type` 作为标签（矩形节点 `N0[首页]`）
   * - 边用 `action` 作为标签（`N0 -->|tap 搜索| N1`）
   * - 已访问节点：绿色实线边框
   * - 未访问节点（可达）：粉色虚线边框
   *
   * 仅在边目标中出现但不在图谱节点表中的指纹也会作为节点展示，
   * 标签为「未访问」。
   *
   * @returns Mermaid `graph TD` 代码字符串
   */
  generateMermaidGraph(): string {
    const nodes = this.graph.getAllNodes();
    const edges = this.graph.getAllEdges();

    // 收集所有指纹（包括仅在边目标中出现的）
    const allFingerprints = new Set<string>();
    for (const n of nodes) {
      allFingerprints.add(n.fingerprint);
    }
    for (const e of edges) {
      allFingerprints.add(e.from_fingerprint);
      allFingerprints.add(e.to_fingerprint);
    }

    // 指纹 -> 短 ID（Mermaid 节点标识符需简短且无特殊字符）
    const idMap = new Map<string, string>();
    const fingerprints = Array.from(allFingerprints);
    fingerprints.forEach((fp, idx) => {
      idMap.set(fp, `N${idx}`);
    });

    const lines: string[] = ['graph TD'];

    // 节点声明
    for (const fp of fingerprints) {
      const id = idMap.get(fp) as string;
      const node = this.graph.getNode(fp);
      const label = node?.page_type ?? '未访问';
      lines.push(`  ${id}[${escapeMermaidNodeLabel(label)}]`);
    }

    // 边
    for (const e of edges) {
      const fromId = idMap.get(e.from_fingerprint) as string;
      const toId = idMap.get(e.to_fingerprint) as string;
      const label = escapeMermaidEdgeLabel(e.action);
      lines.push(`  ${fromId} -->|${label}| ${toId}`);
    }

    // 样式定义：已访问实线、未访问虚线
    lines.push(
      '  classDef visited fill:#90EE90,stroke:#333,stroke-width:2px',
    );
    lines.push(
      '  classDef unvisited fill:#FFB6C1,stroke:#999,stroke-dasharray: 5 5,stroke-width:2px',
    );

    const visitedIds: string[] = [];
    const unvisitedIds: string[] = [];
    for (const fp of fingerprints) {
      const id = idMap.get(fp) as string;
      const node = this.graph.getNode(fp);
      if (node !== undefined && node.visit_count > 0) {
        visitedIds.push(id);
      } else {
        unvisitedIds.push(id);
      }
    }
    if (visitedIds.length > 0) {
      lines.push(`  class ${visitedIds.join(',')} visited`);
    }
    if (unvisitedIds.length > 0) {
      lines.push(`  class ${unvisitedIds.join(',')} unvisited`);
    }

    return lines.join('\n');
  }

  /**
   * 生成 D3.js 等可视化库可消费的 JSON 图谱格式。
   *
   * 节点包含 id、label、page_type、visited、visit_count 等字段；
   * 边包含 source、target、label、action、action_type、traversal_count 等字段。
   *
   * @returns 包含 nodes 和 edges 数组的对象
   */
  generateJSONGraph(): { nodes: object[]; edges: object[] } {
    const nodes = this.graph.getAllNodes();
    const edges = this.graph.getAllEdges();

    // 收集所有指纹（包括仅在边目标中出现的）
    const allFingerprints = new Set<string>();
    for (const n of nodes) {
      allFingerprints.add(n.fingerprint);
    }
    for (const e of edges) {
      allFingerprints.add(e.from_fingerprint);
      allFingerprints.add(e.to_fingerprint);
    }

    const jsonNodes: object[] = [];
    for (const fp of allFingerprints) {
      const node = this.graph.getNode(fp);
      if (node) {
        jsonNodes.push({
          id: node.fingerprint,
          label: node.page_type,
          page_type: node.page_type,
          visited: node.visit_count > 0,
          visit_count: node.visit_count,
          first_seen_step: node.first_seen_step,
          key_elements: node.key_elements,
        });
      } else {
        jsonNodes.push({
          id: fp,
          label: '未访问',
          page_type: null,
          visited: false,
          visit_count: 0,
          first_seen_step: null,
          key_elements: [],
        });
      }
    }

    const jsonEdges: object[] = edges.map((e) => ({
      source: e.from_fingerprint,
      target: e.to_fingerprint,
      label: e.action,
      action: e.action,
      action_type: e.action_type,
      target_element: e.target ?? null,
      first_traversed_step: e.first_traversed_step,
      traversal_count: e.traversal_count,
    }));

    return { nodes: jsonNodes, edges: jsonEdges };
  }

  // ===== 内部辅助方法 =====

  /**
   * BFS 计算从已访问节点出发可达但未访问的节点指纹集合。
   *
   * 从所有 `visit_count > 0` 的节点出发，沿边方向进行广度优先搜索，
   * 收集可达但未访问（不在图谱中或 `visit_count === 0`）的节点指纹。
   *
   * @returns 未访问可达节点的指纹集合
   */
  private computeUnvisitedReachableSet(): Set<string> {
    const allNodes = this.graph.getAllNodes();
    const visitedFingerprints = new Set(
      allNodes.filter((n) => n.visit_count > 0).map((n) => n.fingerprint),
    );

    if (visitedFingerprints.size === 0) {
      return new Set();
    }

    const seen = new Set<string>(visitedFingerprints);
    const queue: string[] = [...visitedFingerprints];
    const unvisitedReachable = new Set<string>();

    while (queue.length > 0) {
      const current = queue.shift() as string;
      const outEdges = this.graph.getEdgesFrom(current);
      for (const edge of outEdges) {
        const next = edge.to_fingerprint;
        if (seen.has(next)) {
          continue;
        }
        seen.add(next);
        const node = this.graph.getNode(next);
        if (node === undefined || node.visit_count === 0) {
          unvisitedReachable.add(next);
        }
        queue.push(next);
      }
    }

    return unvisitedReachable;
  }

  /**
   * 根据覆盖率推断探索阶段。
   *
   * - `< 0.3` → `cold_start`
   * - `< 0.7` → `stable`
   * - `>= 0.7` → `mature`
   *
   * @param coverageRate - 节点覆盖率
   * @returns 探索阶段标识
   */
  private derivePhase(
    coverageRate: number,
  ): CoverageReport['phase'] {
    if (coverageRate < COLD_START_THRESHOLD) {
      return 'cold_start';
    }
    if (coverageRate < MATURE_THRESHOLD) {
      return 'stable';
    }
    return 'mature';
  }
}

/**
 * 转义 Mermaid 节点标签中的特殊字符。
 *
 * `]` 会破坏 Mermaid 矩形节点语法 `N0[label]`，替换为 `)`；
 * 换行符替换为空格。
 *
 * @param label - 原始节点标签
 * @returns 转义后的标签
 */
function escapeMermaidNodeLabel(label: string): string {
  return label.replace(/]/g, ')').replace(/[\r\n]/g, ' ').trim();
}

/**
 * 转义 Mermaid 边标签中的特殊字符。
 *
 * `|` 会破坏 Mermaid 边标签语法 `-->|label|`，替换为 `:`；
 * 换行符替换为空格。
 *
 * @param label - 原始边标签
 * @returns 转义后的标签
 */
function escapeMermaidEdgeLabel(label: string): string {
  return label.replace(/\|/g, ':').replace(/[\r\n]/g, ' ').trim();
}
