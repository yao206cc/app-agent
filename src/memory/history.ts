import type {
  CandidateAction,
  HistoryEntry,
  PageDescription,
} from '../types.js';

/**
 * 将候选动作格式化为简洁文本，用于历史摘要。
 *
 * 格式约定：
 * - tap:    `tap <target>`（无 target 时退化为 `tap <bbox>` 或 `tap`）
 * - input:  `input "<text>"`
 * - swipe:  `swipe <direction>`
 * - back:   `back`
 * - wait:   `wait`
 *
 * @param action - 候选动作
 * @returns 动作的简洁文本表示
 */
function formatAction(action: CandidateAction): string {
  switch (action.action) {
    case 'tap': {
      if (action.target) {
        return `tap ${action.target}`;
      }
      if (action.bbox) {
        const [x, y] = action.bbox;
        return `tap (${x},${y})`;
      }
      return 'tap';
    }
    case 'input': {
      const text = action.text ?? '';
      return `input "${text}"`;
    }
    case 'swipe': {
      const dir = action.direction ?? '';
      return dir ? `swipe ${dir}` : 'swipe';
    }
    case 'back':
      return 'back';
    case 'wait':
      return 'wait';
    default:
      return String((action as CandidateAction).action);
  }
}

/**
 * 动作历史存储。
 *
 * 维护探索过程中的动作历史记录，支持：
 * - 追加历史条目
 * - 查询最近 N 步
 * - 生成最近 N 步的文本摘要（供 LLM 上下文使用）
 * - 序列化为可持久化结构
 *
 * 注：本类不负责 SQLite 持久化，仅提供序列化接口；
 * 实际落库由 `storage/sqlite.ts` 完成。
 */
export class HistoryStore {
  /** 内部历史记录数组，按追加顺序保留 */
  private history: HistoryEntry[] = [];

  /**
   * 添加一条历史记录。
   * @param entry - 历史记录条目
   */
  add(entry: HistoryEntry): void {
    this.history.push(entry);
  }

  /**
   * 获取全部历史记录（返回内部数组的浅拷贝，避免外部直接修改）。
   * @returns 历史记录条目数组
   */
  getAll(): HistoryEntry[] {
    return [...this.history];
  }

  /**
   * 获取历史记录条目数。
   * @returns 历史记录数量
   */
  getCount(): number {
    return this.history.length;
  }

  /**
   * 获取最近 N 条历史记录。
   * 若 n 大于当前历史长度，则返回全部历史。
   * 若 n <= 0，返回空数组。
   *
   * @param n - 需要获取的最近条目数
   * @returns 最近 N 条历史记录（按时间正序排列）
   */
  getRecent(n: number): HistoryEntry[] {
    if (n <= 0) {
      return [];
    }
    if (n >= this.history.length) {
      return [...this.history];
    }
    return this.history.slice(this.history.length - n);
  }

  /**
   * 生成最近 N 步的文本摘要，供 LLM 上下文使用。
   *
   * 格式示例：
   * ```
   * [Step 1] 页面: 首页 | 动作: tap 搜索按钮 | 理由: 搜索页未访问过
   * [Step 2] 页面: 搜索页 | 动作: input "手机" | 理由: 输入搜索词
   * [Step 3] 页面: 搜索结果页 | 动作: tap 第1个商品 | 理由: 进入详情
   * ```
   *
   * @param n - 需要摘要的最近条目数
   * @returns 多行文本摘要；无记录时返回空字符串
   */
  getRecentSummary(n: number): string {
    const recent = this.getRecent(n);
    if (recent.length === 0) {
      return '';
    }
    return recent
      .map((entry) => {
        const page = entry.pageDesc?.page_type ?? '未知';
        const action = formatAction(entry.action);
        const reason = entry.reasoning ?? '';
        return `[Step ${entry.step}] 页面: ${page} | 动作: ${action} | 理由: ${reason}`;
      })
      .join('\n');
  }

  /**
   * 转为可序列化格式，用于持久化存储。
   *
   * 返回结构与 HistoryEntry 一致，但显式约束 `pageDesc` 为
   * 纯 `PageDescription` 数据（无方法、无循环引用），可直接 JSON.stringify
   * 后写入 SQLite 的 explore_log 表。
   *
   * 注：实际 SQLite 写入由 `storage/sqlite.ts` 负责，本方法仅提供数据接口。
   *
   * @returns 可序列化的历史记录数组
   */
  toSerializable(): Array<Omit<HistoryEntry, 'pageDesc'> & { pageDesc: PageDescription }> {
    return this.history.map((entry) => ({
      step: entry.step,
      pageDesc: {
        page_type: entry.pageDesc.page_type,
        elements: entry.pageDesc.elements.map((el) => ({
          type: el.type,
          text: el.text,
          bbox: [...el.bbox] as [number, number, number, number],
        })),
        visible_text: entry.pageDesc.visible_text,
      },
      action: {
        action: entry.action.action,
        ...(entry.action.target !== undefined && { target: entry.action.target }),
        ...(entry.action.bbox !== undefined && {
          bbox: [...entry.action.bbox] as [number, number, number, number],
        }),
        ...(entry.action.direction !== undefined && { direction: entry.action.direction }),
        ...(entry.action.text !== undefined && { text: entry.action.text }),
      },
      reasoning: entry.reasoning,
      timestamp: entry.timestamp,
    }));
  }
}
