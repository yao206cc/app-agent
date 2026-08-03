import type { SQLiteDatabase } from '../storage/sqlite.js';
import { logger } from '../logger.js';

/**
 * 探索图谱边的动作类型。
 * 与 CandidateActionType 相比，去掉了 wait（等待动作不会产生状态转移）。
 */
export type GraphActionType = 'tap' | 'swipe' | 'back' | 'input';

/**
 * 图节点：代表一个已访问的页面状态。
 *
 * fingerprint 复用 `state-store.ts` 中 `fingerprint()` 生成的页面状态指纹，
 * 作为节点的唯一标识。
 */
export interface GraphNode {
  /** 页面状态指纹（复用 state-store 的 fingerprint） */
  fingerprint: string;
  /** 页面类型 */
  page_type: string;
  /** 关键元素文本摘要 */
  key_elements: string[];
  /** 首次访问步数 */
  first_seen_step: number;
  /** 访问次数 */
  visit_count: number;
}

/**
 * 图边：代表两个页面状态之间的状态转移。
 *
 * 一条边表示「在 from 页面执行 action 后到达 to 页面」。
 */
export interface GraphEdge {
  /** 起始页面指纹 */
  from_fingerprint: string;
  /** 目标页面指纹 */
  to_fingerprint: string;
  /** 动作描述（如 "tap 搜索按钮"） */
  action: string;
  /** 动作类型 */
  action_type: GraphActionType;
  /** 目标元素描述 */
  target?: string;
  /** 首次穿越该边的步数 */
  first_traversed_step: number;
  /** 该边被穿越的次数 */
  traversal_count: number;
}

/** explore_nodes 表行的形状（better-sqlite3 查询返回） */
interface NodeRow {
  fingerprint: string;
  page_type: string;
  key_elements: string | null;
  first_seen_step: number;
  visit_count: number;
}

/** explore_edges 表行的形状（better-sqlite3 查询返回） */
interface EdgeRow {
  id: number;
  from_fingerprint: string;
  to_fingerprint: string;
  action: string;
  action_type: string;
  target: string | null;
  first_traversed_step: number;
  traversal_count: number;
}

/**
 * 探索图谱。
 *
 * 维护探索过程中访问过的页面节点与节点之间的状态转移边，
 * 提供节点/边的增删查、最短路径规划（BFS）、未访问方向建议，
 * 以及与 SQLite 的双向同步能力。
 *
 * 典型用法：
 * 1. 每次进入新页面时调用 `addNode()` 记录节点；
 * 2. 执行动作产生状态转移时调用 `addEdge()` 记录边；
 * 3. 需要返回某页面时调用 `findPath()` 规划最短路径；
 * 4. 探索方向选择时调用 `suggestNextUnexplored()` 查漏补缺；
 * 5. 探索结束或周期性调用 `persist()` 落库，重启时 `loadFromDB()` 恢复。
 */
export class ExploreGraph {
  /** 节点表：fingerprint -> GraphNode */
  private nodes: Map<string, GraphNode> = new Map();

  /** 边列表：按添加顺序保留 */
  private edges: GraphEdge[] = [];

  /**
   * 生成边的复合唯一键，用于判断两条边是否代表同一状态转移。
   *
   * 判定依据：(from_fingerprint, to_fingerprint, action, action_type, target) 五元组相同。
   *
   * @param from - 起始页面指纹
   * @param to - 目标页面指纹
   * @param action - 动作描述
   * @param actionType - 动作类型
   * @param target - 目标元素描述（可选）
   * @returns 复合唯一键字符串
   */
  private edgeKey(
    from: string,
    to: string,
    action: string,
    actionType: GraphActionType,
    target?: string,
  ): string {
    return [from, to, action, actionType, target ?? ''].join('\u0000');
  }

  /**
   * 判断给定指纹对应的节点是否「未访问」。
   *
   * 未访问定义：节点不存在于图谱中（仅作为边的目标出现，尚未真正到达），
   * 或存在但 visit_count === 0。
   *
   * @param fingerprint - 页面状态指纹
   * @returns 未访问返回 true，已访问返回 false
   */
  private isNodeUnvisited(fingerprint: string): boolean {
    const node = this.nodes.get(fingerprint);
    return node === undefined || node.visit_count === 0;
  }

  // ---------- SubTask 13.2: 节点/边添加与查询 ----------

  /**
   * 添加节点。
   *
   * - 若指纹已存在：visit_count++，并返回更新后的节点（page_type / key_elements 不覆盖首次记录）。
   * - 若指纹不存在：创建新节点，first_seen_step 设为 step，visit_count 设为 1。
   *
   * @param fingerprint - 页面状态指纹
   * @param page_type - 页面类型
   * @param key_elements - 关键元素文本摘要
   * @param step - 当前探索步数
   * @returns 新建或更新后的节点
   */
  addNode(
    fingerprint: string,
    page_type: string,
    key_elements: string[],
    step: number,
  ): GraphNode {
    const existing = this.nodes.get(fingerprint);
    if (existing) {
      existing.visit_count += 1;
      return existing;
    }
    const node: GraphNode = {
      fingerprint,
      page_type,
      key_elements: [...key_elements],
      first_seen_step: step,
      visit_count: 1,
    };
    this.nodes.set(fingerprint, node);
    return node;
  }

  /**
   * 添加边。
   *
   * - 若 (from, to, action, action_type, target) 五元组已存在：traversal_count++。
   * - 若不存在：创建新边，first_traversed_step 设为 step，traversal_count 设为 1。
   *
   * @param from - 起始页面指纹
   * @param to - 目标页面指纹
   * @param action - 动作描述（如 "tap 搜索按钮"）
   * @param action_type - 动作类型
   * @param target - 目标元素描述（可选）
   * @param step - 当前探索步数
   */
  addEdge(
    from: string,
    to: string,
    action: string,
    action_type: GraphActionType,
    target: string | undefined,
    step: number,
  ): void {
    const key = this.edgeKey(from, to, action, action_type, target);
    for (const edge of this.edges) {
      if (
        this.edgeKey(
          edge.from_fingerprint,
          edge.to_fingerprint,
          edge.action,
          edge.action_type,
          edge.target,
        ) === key
      ) {
        edge.traversal_count += 1;
        return;
      }
    }
    const edge: GraphEdge = {
      from_fingerprint: from,
      to_fingerprint: to,
      action,
      action_type,
      ...(target !== undefined ? { target } : {}),
      first_traversed_step: step,
      traversal_count: 1,
    };
    this.edges.push(edge);
  }

  /**
   * 获取指定指纹的节点。
   *
   * @param fingerprint - 页面状态指纹
   * @returns 节点；不存在返回 undefined
   */
  getNode(fingerprint: string): GraphNode | undefined {
    return this.nodes.get(fingerprint);
  }

  /**
   * 获取从某页面出发的所有边。
   *
   * @param fingerprint - 起始页面指纹
   * @returns 从该页面出发的边数组（浅拷贝）
   */
  getEdgesFrom(fingerprint: string): GraphEdge[] {
    return this.edges.filter((e) => e.from_fingerprint === fingerprint);
  }

  /**
   * 获取到达某页面的所有边。
   *
   * @param fingerprint - 目标页面指纹
   * @returns 到达该页面的边数组（浅拷贝）
   */
  getEdgesTo(fingerprint: string): GraphEdge[] {
    return this.edges.filter((e) => e.to_fingerprint === fingerprint);
  }

  /**
   * 获取全部节点。
   *
   * @returns 节点数组（浅拷贝）
   */
  getAllNodes(): GraphNode[] {
    return [...this.nodes.values()];
  }

  /**
   * 获取全部边。
   *
   * @returns 边数组（浅拷贝）
   */
  getAllEdges(): GraphEdge[] {
    return [...this.edges];
  }

  /**
   * 获取节点总数。
   *
   * @returns 节点数量
   */
  getNodeCount(): number {
    return this.nodes.size;
  }

  /**
   * 获取边总数。
   *
   * @returns 边数量
   */
  getEdgeCount(): number {
    return this.edges.length;
  }

  // ---------- SubTask 13.3: 路径查找（BFS） ----------

  /**
   * BFS 查找从 fromFingerprint 到 toFingerprint 的最短路径。
   *
   * 仅沿着边的方向（from → to）进行广度优先搜索，返回首次找到的最短路径。
   * 用于「回到某个页面」的路径规划。
   *
   * @param fromFingerprint - 起始页面指纹
   * @param toFingerprint - 目标页面指纹
   * @returns 从起始到目标的指纹序列（含两端）；找不到返回 null。起止相同时返回单元素数组。
   */
  findPath(
    fromFingerprint: string,
    toFingerprint: string,
  ): string[] | null {
    if (fromFingerprint === toFingerprint) {
      return [fromFingerprint];
    }

    const queue: string[] = [fromFingerprint];
    const visited = new Set<string>([fromFingerprint]);
    /** 记录每个节点的前驱，用于回溯路径 */
    const prev = new Map<string, string>();

    while (queue.length > 0) {
      const current = queue.shift() as string;
      const outEdges = this.getEdgesFrom(current);
      for (const edge of outEdges) {
        const next = edge.to_fingerprint;
        if (visited.has(next)) {
          continue;
        }
        visited.add(next);
        prev.set(next, current);
        if (next === toFingerprint) {
          // 回溯路径
          const path: string[] = [toFingerprint];
          let cur = toFingerprint;
          while (cur !== fromFingerprint) {
            cur = prev.get(cur) as string;
            path.unshift(cur);
          }
          return path;
        }
        queue.push(next);
      }
    }
    return null;
  }

  // ---------- SubTask 13.4: 未访问节点识别 ----------

  /**
   * 从当前页面出发的边中，找出目标节点未被访问的边（查漏补缺）。
   *
   * 「未访问」指目标节点的 fingerprint 不在图谱中（仅作为边的目标出现），
   * 或存在但 visit_count === 0。
   *
   * @param currentFingerprint - 当前页面指纹
   * @returns 目标节点未访问的边数组
   */
  getUnvisitedTargets(currentFingerprint: string): GraphEdge[] {
    return this.getEdgesFrom(currentFingerprint).filter((edge) =>
      this.isNodeUnvisited(edge.to_fingerprint),
    );
  }

  /**
   * 统计从已访问节点出发的边中，目标节点未被访问的去重数量。
   *
   * 由于总节点数未知，无法精确计算「总未访问节点数」；
   * 此方法返回「可达但尚未到达」的目标节点数量，作为探索完成度的近似参考。
   *
   * @returns 未访问目标节点的去重数量
   */
  getUnvisitedNodeCount(): number {
    const unvisitedTargets = new Set<string>();
    for (const edge of this.edges) {
      if (this.isNodeUnvisited(edge.to_fingerprint)) {
        unvisitedTargets.add(edge.to_fingerprint);
      }
    }
    return unvisitedTargets.size;
  }

  /**
   * 从当前页面可达的、目标节点未访问的边（建议探索方向）。
   *
   * 与 `getUnvisitedTargets()` 等价，语义上用于「下一步该往哪探索」的决策建议。
   *
   * @param currentFingerprint - 当前页面指纹
   * @returns 建议探索的边数组
   */
  suggestNextUnexplored(currentFingerprint: string): GraphEdge[] {
    return this.getUnvisitedTargets(currentFingerprint);
  }

  // ---------- SubTask 13.5: 图谱持久化到 SQLite ----------

  /**
   * 将内存中的图谱保存到 SQLite（upsert 语义）。
   *
   * - 节点：以 fingerprint 为主键 upsert，所有字段以内存值为准覆盖。
   * - 边：以 (from, to, action, action_type, target) 五元组作为业务唯一键，
   *   已存在则更新 traversal_count 等字段，不存在则插入。
   *
   * 整个过程在单个事务中执行，保证原子性。
   *
   * @param db - SQLiteDatabase 实例（需已调用 init()）
   */
  persist(db: SQLiteDatabase): void {
    const database = db.getDatabase();

    const insertNode = database.prepare(`
      INSERT INTO explore_nodes (fingerprint, page_type, key_elements, first_seen_step, visit_count)
      VALUES (@fingerprint, @page_type, @key_elements, @first_seen_step, @visit_count)
      ON CONFLICT(fingerprint) DO UPDATE SET
        page_type = excluded.page_type,
        key_elements = excluded.key_elements,
        first_seen_step = excluded.first_seen_step,
        visit_count = excluded.visit_count
    `);

    const findEdge = database.prepare(`
      SELECT id FROM explore_edges
      WHERE from_fingerprint = @from_fingerprint
        AND to_fingerprint = @to_fingerprint
        AND action = @action
        AND action_type = @action_type
        AND COALESCE(target, '') = COALESCE(@target, '')
    `);

    const updateEdge = database.prepare(`
      UPDATE explore_edges SET
        action = @action,
        action_type = @action_type,
        target = @target,
        first_traversed_step = @first_traversed_step,
        traversal_count = @traversal_count
      WHERE id = @id
    `);

    const insertEdge = database.prepare(`
      INSERT INTO explore_edges (from_fingerprint, to_fingerprint, action, action_type, target, first_traversed_step, traversal_count)
      VALUES (@from_fingerprint, @to_fingerprint, @action, @action_type, @target, @first_traversed_step, @traversal_count)
    `);

    const tx = database.transaction(() => {
      for (const node of this.nodes.values()) {
        insertNode.run({
          fingerprint: node.fingerprint,
          page_type: node.page_type,
          key_elements: JSON.stringify(node.key_elements),
          first_seen_step: node.first_seen_step,
          visit_count: node.visit_count,
        });
      }
      for (const edge of this.edges) {
        const existing = findEdge.get({
          from_fingerprint: edge.from_fingerprint,
          to_fingerprint: edge.to_fingerprint,
          action: edge.action,
          action_type: edge.action_type,
          target: edge.target ?? null,
        }) as { id: number } | undefined;
        if (existing) {
          updateEdge.run({
            id: existing.id,
            action: edge.action,
            action_type: edge.action_type,
            target: edge.target ?? null,
            first_traversed_step: edge.first_traversed_step,
            traversal_count: edge.traversal_count,
          });
        } else {
          insertEdge.run({
            from_fingerprint: edge.from_fingerprint,
            to_fingerprint: edge.to_fingerprint,
            action: edge.action,
            action_type: edge.action_type,
            target: edge.target ?? null,
            first_traversed_step: edge.first_traversed_step,
            traversal_count: edge.traversal_count,
          });
        }
      }
    });
    tx();

    logger.info(
      { nodeCount: this.nodes.size, edgeCount: this.edges.length },
      'Explore graph persisted',
    );
  }

  /**
   * 从 SQLite 加载图谱到内存。
   *
   * 加载前会清空内存中已有的节点和边，以 DB 内容为准完全覆盖。
   * key_elements 字段会从 JSON 字符串反序列化为数组；
   * 解析失败时回退为空数组，避免单条脏数据导致整体加载失败。
   *
   * @param db - SQLiteDatabase 实例（需已调用 init()）
   */
  loadFromDB(db: SQLiteDatabase): void {
    const database = db.getDatabase();

    const nodeRows = database
      .prepare(
        'SELECT fingerprint, page_type, key_elements, first_seen_step, visit_count FROM explore_nodes',
      )
      .all() as NodeRow[];

    const edgeRows = database
      .prepare(
        'SELECT id, from_fingerprint, to_fingerprint, action, action_type, target, first_traversed_step, traversal_count FROM explore_edges',
      )
      .all() as EdgeRow[];

    this.nodes.clear();
    this.edges.length = 0;

    for (const row of nodeRows) {
      let keyElements: string[] = [];
      if (row.key_elements) {
        try {
          const parsed: unknown = JSON.parse(row.key_elements);
          if (Array.isArray(parsed)) {
            keyElements = parsed.map((item) => String(item));
          }
        } catch {
          // 解析失败时回退为空数组，保证加载继续
        }
      }
      this.nodes.set(row.fingerprint, {
        fingerprint: row.fingerprint,
        page_type: row.page_type,
        key_elements: keyElements,
        first_seen_step: row.first_seen_step,
        visit_count: row.visit_count,
      });
    }

    for (const row of edgeRows) {
      const edge: GraphEdge = {
        from_fingerprint: row.from_fingerprint,
        to_fingerprint: row.to_fingerprint,
        action: row.action,
        action_type: row.action_type as GraphActionType,
        ...(row.target !== null ? { target: row.target } : {}),
        first_traversed_step: row.first_traversed_step,
        traversal_count: row.traversal_count,
      };
      this.edges.push(edge);
    }

    logger.info(
      { nodeCount: this.nodes.size, edgeCount: this.edges.length },
      'Explore graph loaded from DB',
    );
  }
}
