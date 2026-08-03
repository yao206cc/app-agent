import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { Snapshot } from '../types.js';
import type {
  PageCategory,
  PageClassificationRecord,
} from '../memory/page-classifier.js';
import { logger } from '../logger.js';

/**
 * 安全解析 JSON 字符串数组。
 *
 * @param text - JSON 字符串
 * @returns 解析后的数组；解析失败返回空数组
 */
function parseStringArray(text: string): string[] {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * SQLite 存储层。
 * 负责快照记录与探索动作日志的持久化存储，使用 better-sqlite3 同步 API。
 */
export class SQLiteDatabase {
  private db: Database.Database;
  private dbPath: string;

  /**
   * 创建 SQLiteDatabase 实例并打开数据库连接。
   * 若父目录不存在会自动递归创建。
   * @param dbPath - 数据库文件路径，默认 'data/explore.db'
   */
  constructor(dbPath: string = 'data/explore.db') {
    this.dbPath = dbPath;
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
    this.db = new Database(dbPath);
  }

  /**
   * 初始化数据库，创建 snapshots、explore_log、explore_nodes 与 explore_edges 表结构。
   * 幂等操作，应在构造后、执行任何读写操作前调用。
   *
   * 注：explore_nodes / explore_edges 表为二期 Task 13 探索图谱模块引入，
   * page_history 表为三期 Task 25 时序记忆模块引入，
   * 均使用 `CREATE TABLE IF NOT EXISTS` 以保持对已存在数据库的向后兼容。
   */
  init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        step INTEGER NOT NULL,
        app_package TEXT,
        app_activity TEXT,
        context TEXT,
        screenshot_path TEXT,
        page_description TEXT,
        fingerprint TEXT,
        raw_data_path TEXT
      );

      CREATE TABLE IF NOT EXISTS explore_log (
        step INTEGER PRIMARY KEY,
        snapshot_id TEXT,
        action TEXT,
        reasoning TEXT,
        timestamp INTEGER,
        FOREIGN KEY (snapshot_id) REFERENCES snapshots(id)
      );

      CREATE TABLE IF NOT EXISTS explore_nodes (
        fingerprint TEXT PRIMARY KEY,
        page_type TEXT,
        key_elements TEXT,
        first_seen_step INTEGER,
        visit_count INTEGER
      );

      CREATE TABLE IF NOT EXISTS explore_edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_fingerprint TEXT,
        to_fingerprint TEXT,
        action TEXT,
        action_type TEXT,
        target TEXT,
        first_traversed_step INTEGER,
        traversal_count INTEGER,
        FOREIGN KEY (from_fingerprint) REFERENCES explore_nodes(fingerprint),
        FOREIGN KEY (to_fingerprint) REFERENCES explore_nodes(fingerprint)
      );

      CREATE INDEX IF NOT EXISTS idx_explore_edges_from ON explore_edges(from_fingerprint);
      CREATE INDEX IF NOT EXISTS idx_explore_edges_to ON explore_edges(to_fingerprint);

      CREATE TABLE IF NOT EXISTS element_knowledge (
        id TEXT PRIMARY KEY,
        page_fingerprint TEXT,
        element_text TEXT,
        element_type TEXT,
        bbox_summary TEXT,
        semantic_role TEXT,
        confidence REAL,
        learned INTEGER,
        action_history TEXT,
        FOREIGN KEY (page_fingerprint) REFERENCES explore_nodes(fingerprint)
      );

      CREATE TABLE IF NOT EXISTS page_categories (
        category TEXT PRIMARY KEY,
        description TEXT,
        typical_features TEXT,
        example_fingerprints TEXT
      );

      CREATE TABLE IF NOT EXISTS page_classifications (
        fingerprint TEXT PRIMARY KEY,
        raw_page_type TEXT,
        category TEXT,
        visible_text TEXT,
        element_count INTEGER,
        timestamp INTEGER,
        FOREIGN KEY (category) REFERENCES page_categories(category)
      );

      CREATE TABLE IF NOT EXISTS page_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        page_fingerprint TEXT NOT NULL,
        page_type TEXT,
        timestamp INTEGER NOT NULL,
        step INTEGER,
        key_values TEXT,
        dom_hash TEXT,
        screenshot_path TEXT,
        page_description TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_page_history_fp ON page_history(page_fingerprint);
    `);
    logger.info({ dbPath: this.dbPath }, 'SQLite database initialized');
  }

  /**
   * 获取底层 better-sqlite3 Database 实例。
   *
   * 供探索图谱模块（ExploreGraph）等需要直接执行 SQL 的上层组件使用，
   * 调用方应仅执行幂等或查询语句，避免破坏数据一致性。
   *
   * @returns better-sqlite3 Database 实例
   */
  getDatabase(): Database.Database {
    return this.db;
  }

  /**
   * 保存快照记录到数据库。
   * page_description 字段会被序列化为 JSON 字符串存储；
   * raw_data_path 暂存为 NULL（由 FileSystemStorage 写入的 JSON 路径）。
   * @param snapshot - 快照对象
   */
  saveSnapshot(snapshot: Snapshot): void {
    const stmt = this.db.prepare(`
      INSERT INTO snapshots (
        id, timestamp, step, app_package, app_activity, context,
        screenshot_path, page_description, fingerprint, raw_data_path
      ) VALUES (
        @id, @timestamp, @step, @app_package, @app_activity, @context,
        @screenshot_path, @page_description, @fingerprint, @raw_data_path
      )
    `);
    stmt.run({
      id: snapshot.id,
      timestamp: snapshot.timestamp,
      step: snapshot.step,
      app_package: snapshot.app.package,
      app_activity: snapshot.app.activity,
      context: snapshot.context,
      screenshot_path: snapshot.screenshotPath,
      page_description: snapshot.pageDescription
        ? JSON.stringify(snapshot.pageDescription)
        : null,
      fingerprint: snapshot.fingerprint,
      raw_data_path: null,
    });
    logger.debug(
      { snapshotId: snapshot.id, step: snapshot.step },
      'Snapshot saved',
    );
  }

  /**
   * 保存探索动作日志到数据库。
   * @param step - 步骤序号（主键）
   * @param snapshotId - 关联的快照 ID
   * @param action - 执行的动作描述
   * @param reasoning - 决策理由
   */
  saveLog(
    step: number,
    snapshotId: string,
    action: string,
    reasoning: string,
  ): void {
    const stmt = this.db.prepare(`
      INSERT INTO explore_log (step, snapshot_id, action, reasoning, timestamp)
      VALUES (@step, @snapshot_id, @action, @reasoning, @timestamp)
    `);
    stmt.run({
      step,
      snapshot_id: snapshotId,
      action,
      reasoning,
      timestamp: Date.now(),
    });
    logger.debug({ step, snapshotId, action }, 'Log entry saved');
  }

  /**
   * 保存（upsert）一条页面分类到 page_categories 表。
   *
   * typical_features 与 example_fingerprints 字段会被序列化为 JSON 字符串存储。
   * 使用 INSERT OR REPLACE 实现幂等写入。
   *
   * @param category - 页面分类对象
   */
  savePageCategory(category: PageCategory): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO page_categories (
        category, description, typical_features, example_fingerprints
      ) VALUES (
        @category, @description, @typical_features, @example_fingerprints
      )
    `);
    stmt.run({
      category: category.category,
      description: category.description,
      typical_features: JSON.stringify(category.typical_features),
      example_fingerprints: JSON.stringify(category.example_fingerprints),
    });
  }

  /**
   * 保存（upsert）一条页面分类记录到 page_classifications 表。
   *
   * 使用 INSERT OR REPLACE 实现幂等写入。
   *
   * @param record - 页面分类记录
   */
  savePageClassification(record: PageClassificationRecord): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO page_classifications (
        fingerprint, raw_page_type, category, visible_text, element_count, timestamp
      ) VALUES (
        @fingerprint, @raw_page_type, @category, @visible_text, @element_count, @timestamp
      )
    `);
    stmt.run({
      fingerprint: record.fingerprint,
      raw_page_type: record.raw_page_type,
      category: record.category,
      visible_text: record.visible_text,
      element_count: record.element_count,
      timestamp: record.timestamp,
    });
  }

  /**
   * 从 page_categories 表加载全部分类。
   *
   * typical_features 与 example_fingerprints 字段会从 JSON 字符串反序列化为数组。
   *
   * @returns 全部页面分类数组
   */
  loadPageCategories(): PageCategory[] {
    const stmt = this.db.prepare(
      'SELECT category, description, typical_features, example_fingerprints FROM page_categories',
    );
    const rows = stmt.all() as Array<{
      category: string;
      description: string;
      typical_features: string;
      example_fingerprints: string;
    }>;
    return rows.map((row) => ({
      category: row.category,
      description: row.description ?? '',
      typical_features: parseStringArray(row.typical_features),
      example_fingerprints: parseStringArray(row.example_fingerprints),
    }));
  }

  /**
   * 从 page_classifications 表加载全部分类记录。
   *
   * @returns 全部页面分类记录数组
   */
  loadPageClassifications(): PageClassificationRecord[] {
    const stmt = this.db.prepare(
      'SELECT fingerprint, raw_page_type, category, visible_text, element_count, timestamp FROM page_classifications',
    );
    const rows = stmt.all() as Array<{
      fingerprint: string;
      raw_page_type: string;
      category: string;
      visible_text: string;
      element_count: number;
      timestamp: number;
    }>;
    return rows.map((row) => ({
      fingerprint: row.fingerprint,
      raw_page_type: row.raw_page_type ?? '',
      category: row.category ?? '',
      visible_text: row.visible_text ?? '',
      element_count: row.element_count ?? 0,
      timestamp: row.timestamp ?? 0,
    }));
  }

  /**
   * 关闭数据库连接，释放底层资源。
   */
  close(): void {
    this.db.close();
    logger.info({ dbPath: this.dbPath }, 'SQLite database closed');
  }
}
