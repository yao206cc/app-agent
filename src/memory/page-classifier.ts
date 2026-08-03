import type OpenAI from 'openai';
import type { LLMClient } from '../llm/client.js';
import type { SQLiteDatabase } from '../storage/sqlite.js';
import { logger } from '../logger.js';

/**
 * 页面分类。
 */
export interface PageCategory {
  /** 分类名称（如 "商品列表页"） */
  category: string;
  /** 分类描述 */
  description: string;
  /** 典型特征 */
  typical_features: string[];
  /** 属于该分类的页面指纹 */
  example_fingerprints: string[];
}

/**
 * 页面分类记录。
 */
export interface PageClassificationRecord {
  /** 页面指纹 */
  fingerprint: string;
  /** 视觉模型原始输出的 page_type */
  raw_page_type: string;
  /** 归纳后的分类 */
  category: string;
  /** 页面可见文字 */
  visible_text: string;
  /** 页面元素数量 */
  element_count: number;
  /** 记录时间戳 */
  timestamp: number;
}

/** LLM 归纳响应结构 */
interface InductResponse {
  categories: Array<{
    category: string;
    description: string;
    typical_features: string[];
    fingerprints: string[];
  }>;
}

/** 每批 LLM 归纳的页面记录数 */
const BATCH_SIZE = 20;

/** 触发归纳的最少页面记录数 */
const MIN_RECORDS_FOR_INDUCTION = 5;

/** 可见文字在 prompt 中的最大长度 */
const MAX_VISIBLE_TEXT_LENGTH = 200;

/**
 * 构建 LLM 归纳 prompt。
 *
 * @param records - 当前批次的页面记录
 * @returns 完整的 prompt 文本
 */
function buildInductPrompt(records: PageClassificationRecord[]): string {
  const lines = records.map((record, index) => {
    const visibleText =
      record.visible_text.length > MAX_VISIBLE_TEXT_LENGTH
        ? record.visible_text.slice(0, MAX_VISIBLE_TEXT_LENGTH) + '...'
        : record.visible_text;
    return `${index + 1}. 指纹: "${record.fingerprint}", 原始类型: "${record.raw_page_type}", 可见文字: "${visibleText}", 元素数: ${record.element_count}`;
  });

  return `请分析以下页面记录，归纳出页面分类体系。

页面记录：
${lines.join('\n')}

要求：
1. 将相似的页面归为同一分类
2. 为每个分类命名（简洁，如"首页"/"商品列表页"/"商品详情页"）
3. 描述每个分类的典型特征
4. 不同视觉模型对同一类页面的原始描述可能不同，请归一化

输出 JSON:
{"categories": [
  {"category": "首页", "description": "app 主入口页，含 tab 栏和推荐内容", "typical_features": ["底部 tab 栏", "推荐卡片"], "fingerprints": ["fp1", "fp2"]}
]}`;
}

/**
 * 页面分类器。
 *
 * 维护页面分类体系与页面分类记录，支持：
 * - 离线归纳：批量调用 LLM 分析已见页面，归纳出分类体系
 * - 在线查询：根据页面指纹或原始 page_type 获取分类信息
 * - 持久化：将分类体系与分类记录写入/读取 SQLite
 */
export class PageClassifier {
  /** 分类体系：category 名称 -> PageCategory */
  private categories: Map<string, PageCategory> = new Map();

  /** 分类记录：fingerprint -> PageClassificationRecord */
  private classifications: Map<string, PageClassificationRecord> = new Map();

  // ===== SubTask 15.1: 离线归纳 =====

  /**
   * 离线归纳任务：LLM 复盘所有已见页面，更新分类体系。
   *
   * 如果页面记录少于 5 个，跳过归纳（数据太少）。
   * 批量（每批 20 个）调用 LLM 进行归纳，并更新分类体系与各页面的分类。
   * 单批失败会记录日志并继续下一批，不影响整体流程。
   *
   * @param llmClient - LLM 客户端
   * @param pageRecords - 所有已见页面记录
   */
  async inductCategories(
    llmClient: LLMClient,
    pageRecords: PageClassificationRecord[],
  ): Promise<void> {
    if (pageRecords.length < MIN_RECORDS_FOR_INDUCTION) {
      logger.info(
        { count: pageRecords.length, min: MIN_RECORDS_FOR_INDUCTION },
        '页面记录太少，跳过归纳',
      );
      return;
    }

    // 确保所有记录都在 classifications 中（不覆盖已有记录，保留已归纳的 category）
    for (const record of pageRecords) {
      if (!this.classifications.has(record.fingerprint)) {
        this.classifications.set(record.fingerprint, { ...record });
      }
    }

    // 分批调用 LLM
    for (let i = 0; i < pageRecords.length; i += BATCH_SIZE) {
      const batch = pageRecords.slice(i, i + BATCH_SIZE);
      const batchIndex = Math.floor(i / BATCH_SIZE);
      const prompt = buildInductPrompt(batch);
      const messages: OpenAI.ChatCompletionMessageParam[] = [
        { role: 'system', content: '你是一个移动 app UI 分析专家。' },
        { role: 'user', content: prompt },
      ];

      try {
        const response = await llmClient.chatForJSON<InductResponse>(messages);
        this.applyInductResponse(response);
        logger.info(
          { batchIndex, batchSize: batch.length },
          '归纳批次完成',
        );
      } catch (err) {
        logger.error(
          { err, batchIndex, batchSize: batch.length },
          '归纳批次失败',
        );
      }
    }
  }

  /**
   * 将 LLM 归纳响应应用到分类体系与分类记录中。
   *
   * 对于响应中的每个分类：
   * 1. 合并到 categories（指纹去重、特征合并）
   * 2. 更新对应分类记录的 category 字段
   *
   * @param response - LLM 归纳响应
   */
  private applyInductResponse(response: InductResponse): void {
    if (!response?.categories || !Array.isArray(response.categories)) {
      return;
    }

    for (const cat of response.categories) {
      if (!cat.category) continue;

      // 合并 fingerprints（去重）
      const existing = this.categories.get(cat.category);
      const fingerprints = new Set<string>(
        existing?.example_fingerprints ?? [],
      );
      for (const fp of cat.fingerprints ?? []) {
        fingerprints.add(fp);
      }

      // 合并 typical_features（优先使用新值，为空时保留旧值）
      const features = cat.typical_features ?? [];
      const mergedFeatures =
        features.length > 0 ? features : existing?.typical_features ?? [];

      this.categories.set(cat.category, {
        category: cat.category,
        description: cat.description ?? existing?.description ?? '',
        typical_features: mergedFeatures,
        example_fingerprints: Array.from(fingerprints),
      });

      // 更新每个页面的 category（从原始 page_type 映射到归纳后的分类）
      for (const fp of cat.fingerprints ?? []) {
        const record = this.classifications.get(fp);
        if (record) {
          record.category = cat.category;
        }
      }
    }
  }

  // ===== SubTask 15.2: 存储与检索 =====

  /**
   * 获取指定名称的分类。
   *
   * @param categoryName - 分类名称
   * @returns 分类对象，不存在返回 undefined
   */
  getCategory(categoryName: string): PageCategory | undefined {
    return this.categories.get(categoryName);
  }

  /**
   * 获取所有分类。
   *
   * @returns 全部分类数组
   */
  getAllCategories(): PageCategory[] {
    return Array.from(this.categories.values());
  }

  /**
   * 返回某页面的分类。
   *
   * @param fingerprint - 页面指纹
   * @returns 分类名称；未分类或不存在返回 undefined
   */
  classify(fingerprint: string): string | undefined {
    const record = this.classifications.get(fingerprint);
    return record?.category || undefined;
  }

  /**
   * 添加单条分类记录（在线时，视觉模型输出后调用）。
   *
   * 若指纹已存在，覆盖原有记录。
   *
   * @param record - 页面分类记录
   */
  addClassification(record: PageClassificationRecord): void {
    this.classifications.set(record.fingerprint, { ...record });
  }

  /**
   * 获取某页面的分类记录。
   *
   * @param fingerprint - 页面指纹
   * @returns 分类记录，不存在返回 undefined
   */
  getClassification(
    fingerprint: string,
  ): PageClassificationRecord | undefined {
    return this.classifications.get(fingerprint);
  }

  // ===== SubTask 15.3: 在线辅助决策 =====

  /**
   * 根据视觉模型原始 page_type 查找归纳后的分类。
   *
   * 统计所有具有该 raw_page_type 的分类记录中出现次数最多的分类。
   *
   * @param rawPageType - 视觉模型原始输出的 page_type
   * @returns 归纳后的分类名称，未找到返回 undefined
   */
  getCategoryByPageType(rawPageType: string): string | undefined {
    const counts = new Map<string, number>();
    for (const record of this.classifications.values()) {
      if (record.raw_page_type === rawPageType && record.category) {
        counts.set(record.category, (counts.get(record.category) ?? 0) + 1);
      }
    }

    let bestCategory: string | undefined;
    let bestCount = 0;
    for (const [cat, count] of counts) {
      if (count > bestCount) {
        bestCategory = cat;
        bestCount = count;
      }
    }
    return bestCategory;
  }

  /**
   * 获取页面分类描述（供 LLM 决策上下文使用）。
   *
   * 示例输出："这是商品列表页，通常有商品卡片和筛选器"
   *
   * @param fingerprint - 页面指纹
   * @returns 分类描述文本；未分类时返回原始 page_type 描述
   */
  getCategoryDescription(fingerprint: string): string {
    const record = this.classifications.get(fingerprint);
    if (!record) {
      return '未知页面';
    }

    const category = this.categories.get(record.category);
    if (!category) {
      return `页面类型: ${record.raw_page_type}`;
    }

    const features =
      category.typical_features.length > 0
        ? `，通常有${category.typical_features.join('、')}`
        : '';
    return `这是${category.category}，${category.description}${features}`;
  }

  /**
   * 获取分类统计信息。
   *
   * @returns 统计信息：总页面数、总分类数、分类分布
   */
  getStats(): {
    totalPages: number;
    totalCategories: number;
    categoryDistribution: Record<string, number>;
  } {
    const categoryDistribution: Record<string, number> = {};
    for (const record of this.classifications.values()) {
      const cat = record.category || '(未分类)';
      categoryDistribution[cat] = (categoryDistribution[cat] ?? 0) + 1;
    }
    return {
      totalPages: this.classifications.size,
      totalCategories: this.categories.size,
      categoryDistribution,
    };
  }

  // ===== 持久化 =====

  /**
   * 将分类体系与分类记录持久化到 SQLite。
   *
   * 先写入分类体系（page_categories），再写入分类记录（page_classifications），
   * 以满足外键约束。使用 INSERT OR REPLACE 实现幂等写入。
   *
   * @param db - SQLite 数据库实例
   */
  persist(db: SQLiteDatabase): void {
    // 先写入分类
    for (const category of this.categories.values()) {
      db.savePageCategory(category);
    }

    // 再写入分类记录
    for (const record of this.classifications.values()) {
      db.savePageClassification(record);
    }

    logger.info(
      {
        categories: this.categories.size,
        classifications: this.classifications.size,
      },
      '页面分类数据已持久化',
    );
  }

  /**
   * 从 SQLite 加载分类体系与分类记录。
   *
   * 加载后会清空当前内存中的数据，替换为数据库内容。
   *
   * @param db - SQLite 数据库实例
   */
  loadFromDB(db: SQLiteDatabase): void {
    // 加载分类
    const categories = db.loadPageCategories();
    this.categories.clear();
    for (const cat of categories) {
      this.categories.set(cat.category, cat);
    }

    // 加载分类记录
    const classifications = db.loadPageClassifications();
    this.classifications.clear();
    for (const record of classifications) {
      this.classifications.set(record.fingerprint, record);
    }

    logger.info(
      {
        categories: this.categories.size,
        classifications: this.classifications.size,
      },
      '页面分类数据已从数据库加载',
    );
  }
}
