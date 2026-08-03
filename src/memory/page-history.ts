import type { PageDescription } from '../types.js';
import type { SQLiteDatabase } from '../storage/sqlite.js';
import { logger } from '../logger.js';

/**
 * 单次页面快照记录。
 *
 * 对应某一页面在某一步骤/时间点的状态快照，
 * 用于时序记忆中按 page_fingerprint 归档多次观察。
 */
export interface PageSnapshotRecord {
  /** 时间戳（ms） */
  timestamp: number;
  /** 探索步骤序号 */
  step: number;
  /** 关键元素值（价格、库存等），由 extractKeyValues 提取 */
  key_values: Record<string, string>;
  /** DOM 哈希（用于检测页面结构变化） */
  dom_hash: string;
  /** 截图文件路径 */
  screenshot_path: string;
  /** 序列化为 JSON 的 PageDescription；可选 */
  page_description?: string;
}

/**
 * 单个页面的历史归档。
 *
 * 以 page_fingerprint 为主键，按时间顺序维护若干快照记录。
 */
export interface PageHistory {
  /** 页面状态指纹 */
  page_fingerprint: string;
  /** 页面类型（来自 PageDescription.page_type） */
  page_type: string;
  /** 时序快照列表（按追加顺序，通常等价于时间升序） */
  snapshots: PageSnapshotRecord[];
}

/**
 * 两次快照之间的对比结果。
 */
export interface HistoryDiff {
  /** 页面指纹 */
  page_fingerprint: string;
  /** 值发生变化的 key_values 键 */
  changed_keys: string[];
  /** 新增的键 */
  added_keys: string[];
  /** 消失的键 */
  removed_keys: string[];
  /** DOM 哈希是否变化 */
  dom_hash_changed: boolean;
  /** 旧快照；若仅有一次快照则为 undefined */
  old_snapshot?: PageSnapshotRecord;
  /** 新快照 */
  new_snapshot: PageSnapshotRecord;
  /** 人类可读的变化摘要 */
  summary: string;
}

/** 价格正则：匹配 ¥99 / ￥99 / 价格 99 等 */
const PRICE_REGEX = /[¥￥]\s*\d+(?:\.\d+)?/;

/** 库存正则：匹配 有货 / 无货 / 缺货 / 库存: 100 等 */
const STOCK_REGEX = /(有货|无货|缺货|库存\s*[:：]?\s*\d*)/;

/** 销量正则：匹配 已售100 / 销量 100 / 月销 100 等 */
const SALES_REGEX = /(已售\s*\d+|销量\s*[:：]?\s*\d+|月销\s*\d+)/;

/**
 * 从文本中提取第一个匹配项。
 *
 * @param text - 待匹配文本
 * @param regex - 正则表达式
 * @returns 第一个匹配字符串；无匹配返回 undefined
 */
function firstMatch(text: string, regex: RegExp): string | undefined {
  const match = text.match(regex);
  return match && match.length > 0 ? match[0] : undefined;
}

/**
 * 时序记忆存储，按 page_fingerprint 归档页面多次快照，并支持对比与持久化。
 *
 * 三期 Task 25 实现：
 * - SubTask 25.1：按 page_fingerprint 归档时序快照
 * - SubTask 25.2：关键元素值提取
 * - SubTask 25.3：历史对比接口
 * - 持久化：SQLite 读写
 */
export class PageHistoryStore {
  /** 以 page_fingerprint 为键的时序历史 */
  private histories: Map<string, PageHistory> = new Map();

  // ===== SubTask 25.1: 按 page_fingerprint 归档时序快照 =====

  /**
   * 追加一条页面快照到对应指纹的历史中。
   *
   * 若该指纹尚无历史，会先创建新的 PageHistory。
   *
   * @param fingerprint - 页面状态指纹
   * @param pageType - 页面类型
   * @param record - 页面快照记录
   */
  addSnapshot(
    fingerprint: string,
    pageType: string,
    record: PageSnapshotRecord,
  ): void {
    let history = this.histories.get(fingerprint);
    if (!history) {
      history = {
        page_fingerprint: fingerprint,
        page_type: pageType,
        snapshots: [],
      };
      this.histories.set(fingerprint, history);
    } else if (!history.page_type) {
      // 兼容首次创建时 page_type 为空的情况
      history.page_type = pageType;
    }
    history.snapshots.push(record);
    logger.debug(
      { fingerprint, pageType, step: record.step, count: history.snapshots.length },
      'Page snapshot archived',
    );
  }

  /**
   * 获取指定指纹的页面历史。
   *
   * @param fingerprint - 页面状态指纹
   * @returns 历史对象；不存在返回 undefined
   */
  getHistory(fingerprint: string): PageHistory | undefined {
    return this.histories.get(fingerprint);
  }

  /**
   * 获取全部页面历史。
   *
   * @returns 全部 PageHistory 数组
   */
  getAllHistories(): PageHistory[] {
    return Array.from(this.histories.values());
  }

  // ===== SubTask 25.2: 关键元素值提取 =====

  /**
   * 从 PageDescription 中提取关键元素值。
   *
   * 简单规则（基于正则，后期可由 LLM 辅助提取）：
   * - 文本含 ¥/￥/价格 → { "price": "¥99" }
   * - 文本含 库存/有货/无货/缺货 → { "stock": "有货" }
   * - 文本含 销量/已售/月销 → { "sales": "已售100" }
   *
   * 同时遍历 elements 的 text 与 visible_text，取首次匹配值。
   *
   * @param pageDesc - 视觉模型输出的页面描述
   * @returns 关键元素值键值对
   */
  extractKeyValues(pageDesc: PageDescription): Record<string, string> {
    const keyValues: Record<string, string> = {};

    // 收集所有待匹配文本：先 elements 的 text，再 visible_text
    const texts: string[] = [];
    for (const element of pageDesc.elements) {
      if (element.text) {
        texts.push(element.text);
      }
    }
    if (pageDesc.visible_text) {
      texts.push(pageDesc.visible_text);
    }

    for (const text of texts) {
      if (!text) continue;

      // 价格
      if (keyValues.price === undefined) {
        const price = firstMatch(text, PRICE_REGEX);
        if (price) {
          keyValues.price = price;
        }
      }
      // 库存
      if (keyValues.stock === undefined) {
        const stock = firstMatch(text, STOCK_REGEX);
        if (stock) {
          keyValues.stock = stock;
        }
      }
      // 销量
      if (keyValues.sales === undefined) {
        const sales = firstMatch(text, SALES_REGEX);
        if (sales) {
          keyValues.sales = sales;
        }
      }

      // 全部命中即可提前结束
      if (
        keyValues.price !== undefined &&
        keyValues.stock !== undefined &&
        keyValues.sales !== undefined
      ) {
        break;
      }
    }

    return keyValues;
  }

  // ===== SubTask 25.3: 历史对比接口 =====

  /**
   * 对比指定页面最近两次快照的差异。
   *
   * 如果该页面快照数少于 2，返回 null。
   *
   * @param fingerprint - 页面状态指纹
   * @returns 历史差异对象；快照不足返回 null
   */
  diff(fingerprint: string): HistoryDiff | null {
    const history = this.histories.get(fingerprint);
    if (!history || history.snapshots.length < 2) {
      return null;
    }
    const snapshots = history.snapshots;
    const oldSnapshot = snapshots[snapshots.length - 2];
    const newSnapshot = snapshots[snapshots.length - 1];
    return this.buildDiff(fingerprint, oldSnapshot, newSnapshot);
  }

  /**
   * 用新记录对比该页面最后一条历史记录。
   *
   * 不会将 newRecord 追加到历史中，仅用于预测性对比。
   * 如果该页面尚无历史快照，返回 null。
   *
   * @param fingerprint - 页面状态指纹
   * @param newRecord - 待对比的新快照记录
   * @returns 历史差异对象；无历史返回 null
   */
  diffWithLast(
    fingerprint: string,
    newRecord: PageSnapshotRecord,
  ): HistoryDiff | null {
    const history = this.histories.get(fingerprint);
    if (!history || history.snapshots.length === 0) {
      return null;
    }
    const oldSnapshot = history.snapshots[history.snapshots.length - 1];
    return this.buildDiff(fingerprint, oldSnapshot, newRecord);
  }

  /**
   * 获取指定页面最新一条快照。
   *
   * @param fingerprint - 页面状态指纹
   * @returns 最新快照；不存在返回 undefined
   */
  getLatestSnapshot(
    fingerprint: string,
  ): PageSnapshotRecord | undefined {
    const history = this.histories.get(fingerprint);
    if (!history || history.snapshots.length === 0) {
      return undefined;
    }
    return history.snapshots[history.snapshots.length - 1];
  }

  /**
   * 获取指定时间点之前（含等值）最近的快照。
   *
   * 在该页面的快照列表中从后向前查找第一条 timestamp <= 指定时间戳的记录。
   *
   * @param fingerprint - 页面状态指纹
   * @param timestamp - 截止时间戳（ms）
   * @returns 最近的历史快照；不存在返回 undefined
   */
  getSnapshotAt(
    fingerprint: string,
    timestamp: number,
  ): PageSnapshotRecord | undefined {
    const history = this.histories.get(fingerprint);
    if (!history || history.snapshots.length === 0) {
      return undefined;
    }
    // 从后向前找第一条 timestamp <= 指定时间戳的记录
    for (let i = history.snapshots.length - 1; i >= 0; i--) {
      const snapshot = history.snapshots[i];
      if (snapshot.timestamp <= timestamp) {
        return snapshot;
      }
    }
    return undefined;
  }

  // ===== 持久化 =====

  /**
   * 将全部时序历史持久化到 SQLite。
   *
   * 使用 INSERT INTO page_history，逐条写入快照记录。
   * 调用方应在 init() 完成后调用。
   *
   * @param db - SQLite 数据库实例
   */
  persist(db: SQLiteDatabase): void {
    const database = db.getDatabase();
    const stmt = database.prepare(`
      INSERT INTO page_history (
        page_fingerprint, page_type, timestamp, step,
        key_values, dom_hash, screenshot_path, page_description
      ) VALUES (
        @page_fingerprint, @page_type, @timestamp, @step,
        @key_values, @dom_hash, @screenshot_path, @page_description
      )
    `);

    let total = 0;
    for (const history of this.histories.values()) {
      for (const snapshot of history.snapshots) {
        stmt.run({
          page_fingerprint: history.page_fingerprint,
          page_type: history.page_type,
          timestamp: snapshot.timestamp,
          step: snapshot.step,
          key_values: JSON.stringify(snapshot.key_values),
          dom_hash: snapshot.dom_hash,
          screenshot_path: snapshot.screenshot_path,
          page_description: snapshot.page_description ?? null,
        });
        total += 1;
      }
    }

    logger.info(
      { histories: this.histories.size, snapshots: total },
      'Page history persisted',
    );
  }

  /**
   * 从 SQLite 加载时序历史，覆盖当前内存中的数据。
   *
   * 按 page_fingerprint 分组、按 timestamp 升序重建快照列表。
   *
   * @param db - SQLite 数据库实例
   */
  loadFromDB(db: SQLiteDatabase): void {
    const database = db.getDatabase();
    const stmt = database.prepare(
      `SELECT page_fingerprint, page_type, timestamp, step,
              key_values, dom_hash, screenshot_path, page_description
       FROM page_history
       ORDER BY page_fingerprint ASC, timestamp ASC`,
    );
    const rows = stmt.all() as Array<{
      page_fingerprint: string;
      page_type: string | null;
      timestamp: number;
      step: number | null;
      key_values: string | null;
      dom_hash: string | null;
      screenshot_path: string | null;
      page_description: string | null;
    }>;

    this.histories.clear();

    let total = 0;
    for (const row of rows) {
      let history = this.histories.get(row.page_fingerprint);
      if (!history) {
        history = {
          page_fingerprint: row.page_fingerprint,
          page_type: row.page_type ?? '',
          snapshots: [],
        };
        this.histories.set(row.page_fingerprint, history);
      }

      let keyValues: Record<string, string> = {};
      if (row.key_values) {
        try {
          const parsed = JSON.parse(row.key_values);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            keyValues = parsed as Record<string, string>;
          }
        } catch {
          // 解析失败保留空对象
        }
      }

      history.snapshots.push({
        timestamp: row.timestamp,
        step: row.step ?? 0,
        key_values: keyValues,
        dom_hash: row.dom_hash ?? '',
        screenshot_path: row.screenshot_path ?? '',
        page_description: row.page_description ?? undefined,
      });
      total += 1;
    }

    logger.info(
      { histories: this.histories.size, snapshots: total },
      'Page history loaded from DB',
    );
  }

  // ===== 内部辅助 =====

  /**
   * 构造两条快照之间的差异对象。
   *
   * @param fingerprint - 页面状态指纹
   * @param oldSnapshot - 旧快照
   * @param newSnapshot - 新快照
   * @returns 历史差异对象
   */
  private buildDiff(
    fingerprint: string,
    oldSnapshot: PageSnapshotRecord,
    newSnapshot: PageSnapshotRecord,
  ): HistoryDiff {
    const oldKeys = oldSnapshot.key_values;
    const newKeys = newSnapshot.key_values;

    const oldKeySet = new Set(Object.keys(oldKeys));
    const newKeySet = new Set(Object.keys(newKeys));

    const added_keys: string[] = [];
    const removed_keys: string[] = [];
    const changed_keys: string[] = [];

    // 新增的键：在新快照中但不在旧快照中
    for (const key of newKeySet) {
      if (!oldKeySet.has(key)) {
        added_keys.push(key);
      }
    }
    // 消失的键：在旧快照中但不在新快照中
    for (const key of oldKeySet) {
      if (!newKeySet.has(key)) {
        removed_keys.push(key);
      }
    }
    // 变化的键：两边都有但值不同
    for (const key of oldKeySet) {
      if (newKeySet.has(key) && oldKeys[key] !== newKeys[key]) {
        changed_keys.push(key);
      }
    }

    const dom_hash_changed = oldSnapshot.dom_hash !== newSnapshot.dom_hash;
    const summary = this.buildSummary(
      changed_keys,
      added_keys,
      removed_keys,
      dom_hash_changed,
      oldKeys,
      newKeys,
    );

    return {
      page_fingerprint: fingerprint,
      changed_keys,
      added_keys,
      removed_keys,
      dom_hash_changed,
      old_snapshot: oldSnapshot,
      new_snapshot: newSnapshot,
      summary,
    };
  }

  /**
   * 生成人类可读的变化摘要。
   *
   * 示例输出：
   * "价格从 ¥99 变为 ¥89，新增了 '促销' 字段，DOM 结构变化"
   *
   * @param changedKeys - 值变化的键
   * @param addedKeys - 新增的键
   * @param removedKeys - 消失的键
   * @param domHashChanged - DOM 哈希是否变化
   * @param oldKeys - 旧 key_values
   * @param newKeys - 新 key_values
   * @returns 摘要文本
   */
  private buildSummary(
    changedKeys: string[],
    addedKeys: string[],
    removedKeys: string[],
    domHashChanged: boolean,
    oldKeys: Record<string, string>,
    newKeys: Record<string, string>,
  ): string {
    const parts: string[] = [];

    for (const key of changedKeys) {
      parts.push(`${key}从 ${oldKeys[key]} 变为 ${newKeys[key]}`);
    }
    if (addedKeys.length > 0) {
      const quoted = addedKeys.map((k) => `'${k}'`).join('、');
      parts.push(`新增了 ${quoted} 字段`);
    }
    if (removedKeys.length > 0) {
      const quoted = removedKeys.map((k) => `'${k}'`).join('、');
      parts.push(`消失了 ${quoted} 字段`);
    }
    if (domHashChanged) {
      parts.push('DOM 结构变化');
    }

    if (parts.length === 0) {
      return '无变化';
    }
    return parts.join('，');
  }
}
