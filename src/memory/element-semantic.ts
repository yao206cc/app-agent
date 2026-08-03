import crypto from 'node:crypto';
import type OpenAI from 'openai';

import type { LLMClient } from '../llm/client.js';
import type { SQLiteDatabase } from '../storage/sqlite.js';
import type { CandidateActionType, UIElement } from '../types.js';
import { logger } from '../logger.js';

/**
 * 元素动作历史记录。
 *
 * 记录某个元素被操作后的跳转结果，供后续 LLM 归纳语义角色时使用。
 */
export interface ElementAction {
  /** 探索步数序号 */
  step: number;
  /** 动作类型（仅记录元素级动作：tap/input/swipe） */
  action_type: 'tap' | 'input' | 'swipe';
  /** 跳转到的页面指纹（若发生页面跳转） */
  led_to_page?: string;
  /** 跳转到的页面类型（若发生页面跳转） */
  led_to_page_type?: string;
  /** 动作发生时间戳（毫秒） */
  timestamp: number;
}

/**
 * 元素语义知识。
 *
 * 存储单个 UI 元素的语义信息，包括 LLM 归纳的语义角色、置信度以及
 * 该元素被操作后的历史跳转记录。
 */
export interface ElementKnowledge {
  /** 元素唯一 ID（由 page_fingerprint + element_text + bbox_summary 哈希生成） */
  id: string;
  /** 所在页面指纹 */
  page_fingerprint: string;
  /** 元素文本 */
  element_text: string;
  /** 元素类型（button/card/tab 等） */
  element_type: string;
  /** bbox 摘要（如 "100,200,80,40"） */
  bbox_summary: string;
  /** LLM 归纳的语义角色（如 "搜索入口"/"商品卡片"/"CTA按钮"） */
  semantic_role: string;
  /** 语义归纳置信度 0-1 */
  confidence: number;
  /** 元素被操作后的历史记录 */
  action_history: ElementAction[];
  /** 是否已通过 LLM 归纳 */
  learned: boolean;
}

/** LLM 单条归纳结果。 */
interface LearnResult {
  /** 元素 ID */
  id: string;
  /** 语义角色 */
  semantic_role: string;
  /** 置信度 0-1 */
  confidence: number;
}

/** LLM 归纳响应结构。 */
interface LearnResponse {
  /** 归纳结果列表 */
  results: LearnResult[];
}

/** element_knowledge 表的行结构（用于 SQLite 读取）。 */
interface ElementKnowledgeRow {
  id: string;
  page_fingerprint: string;
  element_text: string;
  element_type: string;
  bbox_summary: string;
  semantic_role: string | null;
  confidence: number | null;
  learned: number;
  action_history: string | null;
}

/** 有效的元素级动作类型集合（ElementAction.action_type 的合法值）。 */
const VALID_ACTION_TYPES: ReadonlySet<string> = new Set([
  'tap',
  'input',
  'swipe',
]);

/** LLM 批量归纳时每批的元素数量。 */
const LEARN_BATCH_SIZE = 10;

/**
 * 从页面指纹中提取页面类型。
 *
 * 指纹格式为 `${page_type}:${textHash}:${elementsCount}`，
 * 取第一个冒号前的部分即为页面类型。
 *
 * @param pageFingerprint - 页面指纹字符串
 * @returns 页面类型字符串
 */
function extractPageType(pageFingerprint: string): string {
  const idx = pageFingerprint.indexOf(':');
  return idx === -1 ? pageFingerprint : pageFingerprint.slice(0, idx);
}

/**
 * 生成元素唯一 ID。
 *
 * 使用 md5 对 `page_fingerprint|element_text|bbox_summary` 取哈希，
 * 保证同一页面同一位置的相同元素生成相同 ID。
 *
 * @param pageFingerprint - 页面指纹
 * @param elementText     - 元素文本
 * @param bboxSummary     - bbox 摘要
 * @returns 元素唯一 ID（md5 哈希）
 */
function generateElementId(
  pageFingerprint: string,
  elementText: string,
  bboxSummary: string,
): string {
  return crypto
    .createHash('md5')
    .update(`${pageFingerprint}|${elementText}|${bboxSummary}`)
    .digest('hex');
}

/**
 * 元素语义库。
 *
 * 维护探索过程中遇到的 UI 元素的语义知识，支持：
 * - 记录元素被操作后的跳转结果（{@link recordAction}）
 * - 离线通过 LLM 归纳元素语义角色（{@link learnSemanticRoles}）
 * - 检索相似元素语义供决策使用（{@link findSimilarElements}）
 * - 持久化到 / 从 SQLite 加载（{@link persist} / {@link loadFromDB}）
 */
export class ElementSemanticStore {
  /** 内部元素知识映射，key 为元素 ID */
  private elements: Map<string, ElementKnowledge> = new Map();

  /**
   * 记录元素被操作后的动作与跳转结果。
   *
   * 流程：
   * 1. 生成元素 ID（page_fingerprint + element.text + bbox 摘要哈希）。
   * 2. 若元素不存在则创建新 ElementKnowledge（semantic_role 留空，learned=false）。
   * 3. 追加 action_history 记录。
   *
   * 仅记录元素级动作（tap/input/swipe），back/wait 等非元素动作会被跳过。
   *
   * @param pageFingerprint - 当前页面指纹
   * @param element         - 被操作的 UI 元素
   * @param action          - 动作类型
   * @param step            - 探索步数序号
   * @param ledToPage       - 跳转到的页面指纹（可选）
   * @param ledToPageType   - 跳转到的页面类型（可选）
   */
  recordAction(
    pageFingerprint: string,
    element: UIElement,
    action: CandidateActionType,
    step: number,
    ledToPage?: string,
    ledToPageType?: string,
  ): void {
    if (!VALID_ACTION_TYPES.has(action)) {
      logger.debug(
        { action },
        'Skipping non-element action in recordAction.',
      );
      return;
    }

    const bboxSummary = element.bbox.join(',');
    const id = generateElementId(pageFingerprint, element.text, bboxSummary);

    let knowledge = this.elements.get(id);
    if (!knowledge) {
      knowledge = {
        id,
        page_fingerprint: pageFingerprint,
        element_text: element.text,
        element_type: element.type,
        bbox_summary: bboxSummary,
        semantic_role: '',
        confidence: 0,
        action_history: [],
        learned: false,
      };
      this.elements.set(id, knowledge);
    }

    const elementAction: ElementAction = {
      step,
      action_type: action as ElementAction['action_type'],
      timestamp: Date.now(),
      ...(ledToPage !== undefined && { led_to_page: ledToPage }),
      ...(ledToPageType !== undefined && { led_to_page_type: ledToPageType }),
    };
    knowledge.action_history.push(elementAction);

    logger.debug(
      { elementId: id, action, step, ledToPageType },
      'Element action recorded.',
    );
  }

  /**
   * 根据 ID 获取元素知识。
   *
   * @param id - 元素 ID
   * @returns 元素知识对象，不存在时返回 undefined
   */
  getElement(id: string): ElementKnowledge | undefined {
    return this.elements.get(id);
  }

  /**
   * 获取指定页面的所有元素知识。
   *
   * @param pageFingerprint - 页面指纹
   * @returns 该页面上的元素知识列表
   */
  getElementsByPage(pageFingerprint: string): ElementKnowledge[] {
    const result: ElementKnowledge[] = [];
    for (const el of this.elements.values()) {
      if (el.page_fingerprint === pageFingerprint) {
        result.push(el);
      }
    }
    return result;
  }

  /**
   * 获取所有未通过 LLM 归纳的元素。
   *
   * @returns learned=false 的元素知识列表
   */
  getUnlearnedElements(): ElementKnowledge[] {
    const result: ElementKnowledge[] = [];
    for (const el of this.elements.values()) {
      if (!el.learned) {
        result.push(el);
      }
    }
    return result;
  }

  /**
   * 获取指定页面已学习（learned=true）的元素。
   *
   * 供决策时参考"这个页面上的元素大概是干什么的"。
   *
   * @param pageFingerprint - 页面指纹
   * @returns 该页面已学习的元素知识列表
   */
  getLearnedElementsByPage(pageFingerprint: string): ElementKnowledge[] {
    const result: ElementKnowledge[] = [];
    for (const el of this.elements.values()) {
      if (el.learned && el.page_fingerprint === pageFingerprint) {
        result.push(el);
      }
    }
    return result;
  }

  /**
   * 在已学习元素中查找相似元素。
   *
   * 查找条件：相同页面类型 + 相同元素类型。
   * 返回结果按文本匹配度排序（文本完全相同的元素排在前面），
   * 供决策时参考"这个按钮大概是干什么的"。
   *
   * @param pageType     - 页面类型
   * @param elementType  - 元素类型
   * @param elementText  - 元素文本（用于排序优先级，不作为过滤条件）
   * @returns 相似元素知识列表
   */
  findSimilarElements(
    pageType: string,
    elementType: string,
    elementText: string,
  ): ElementKnowledge[] {
    const result: ElementKnowledge[] = [];
    for (const el of this.elements.values()) {
      if (!el.learned) continue;
      const elPageType = extractPageType(el.page_fingerprint);
      if (elPageType !== pageType) continue;
      if (el.element_type !== elementType) continue;
      result.push(el);
    }

    // 优先返回文本完全相同的元素
    result.sort((a, b) => {
      const aMatch = a.element_text === elementText ? 0 : 1;
      const bMatch = b.element_text === elementText ? 0 : 1;
      return aMatch - bMatch;
    });

    return result;
  }

  /**
   * 离线通过 LLM 归纳未学习元素的语义角色。
   *
   * 流程：
   * 1. 获取所有 learned=false 的元素。
   * 2. 按 {@link LEARN_BATCH_SIZE}（每批 10 个）分批调用 LLM。
   * 3. 解析 LLM 返回的 JSON，更新元素的 semantic_role、confidence、learned=true。
   *
   * 单批失败不影响其他批次，失败的元素保持 learned=false 以便下次重试。
   *
   * @param llmClient - LLM 客户端实例
   */
  async learnSemanticRoles(llmClient: LLMClient): Promise<void> {
    const unlearned = this.getUnlearnedElements();
    if (unlearned.length === 0) {
      logger.info('No unlearned elements to process.');
      return;
    }

    logger.info({ count: unlearned.length }, 'Starting semantic role learning.');

    for (let i = 0; i < unlearned.length; i += LEARN_BATCH_SIZE) {
      const batch = unlearned.slice(i, i + LEARN_BATCH_SIZE);
      await this.processBatch(llmClient, batch);
    }

    logger.info('Semantic role learning completed.');
  }

  /**
   * 处理单批元素的 LLM 归纳。
   *
   * @param llmClient - LLM 客户端实例
   * @param batch     - 本批元素列表
   */
  private async processBatch(
    llmClient: LLMClient,
    batch: ElementKnowledge[],
  ): Promise<void> {
    const prompt = this.buildLearnPrompt(batch);
    const messages: OpenAI.ChatCompletionMessageParam[] = [
      {
        role: 'system',
        content:
          '你是一个移动 app UI 分析专家。请严格按照用户指令的 JSON schema 输出，不要输出多余内容。',
      },
      { role: 'user', content: prompt },
    ];

    try {
      const response = await llmClient.chatForJSON<LearnResponse>(messages);
      this.applyLearnResult(response, batch);
      logger.debug(
        { batchSize: batch.length },
        'Batch semantic roles learned.',
      );
    } catch (err) {
      logger.error(
        { err, batchSize: batch.length },
        'Failed to learn semantic roles for batch.',
      );
    }
  }

  /**
   * 构建 LLM 归纳 prompt。
   *
   * @param batch - 本批元素列表
   * @returns 组装完成的 prompt 文本
   */
  private buildLearnPrompt(batch: ElementKnowledge[]): string {
    const items = batch
      .map((el, idx) => {
        const pageType = extractPageType(el.page_fingerprint);
        const lastAction = el.action_history[el.action_history.length - 1];
        const ledTo = lastAction?.led_to_page_type ?? '未知';
        return `${idx + 1}. id: ${el.id}, 页面类型: ${pageType}, 元素类型: ${el.element_type}, 文本: "${el.element_text}", 点击后跳转到: ${ledTo}`;
      })
      .join('\n');

    return `你是一个移动 app UI 分析专家。请为以下元素归纳语义角色。

元素列表：
${items}

请为每个元素输出语义角色（如：搜索入口/商品卡片/CTA按钮/导航tab/筛选器等）和置信度。

输出 JSON:
{"results": [{"id": "元素ID", "semantic_role": "搜索入口", "confidence": 0.9}]}`;
  }

  /**
   * 将 LLM 归纳结果应用到元素知识。
   *
   * 仅更新 LLM 返回中包含的元素，未返回的元素保持原状（learned=false），
   * 以便下次 learnSemanticRoles 调用时重试。
   *
   * @param response - LLM 返回的归纳结果
   * @param batch    - 本批元素列表（用于日志）
   */
  private applyLearnResult(
    response: LearnResponse,
    _batch: ElementKnowledge[],
  ): void {
    const results = Array.isArray(response?.results) ? response.results : [];
    for (const item of results) {
      if (!item || typeof item !== 'object') continue;
      const id = item.id;
      if (typeof id !== 'string') continue;
      const el = this.elements.get(id);
      if (!el) continue;

      el.semantic_role =
        typeof item.semantic_role === 'string' ? item.semantic_role : '';
      el.confidence =
        typeof item.confidence === 'number' ? item.confidence : 0;
      el.learned = true;

      logger.debug(
        {
          elementId: id,
          semantic_role: el.semantic_role,
          confidence: el.confidence,
        },
        'Element semantic role learned.',
      );
    }
  }

  /**
   * 将所有元素知识持久化到 SQLite 数据库。
   *
   * 使用 INSERT OR REPLACE 策略，对已存在的元素执行更新。
   * action_history 字段序列化为 JSON 字符串存储。
   *
   * @param db - SQLiteDatabase 实例
   */
  persist(db: SQLiteDatabase): void {
    const database = db.getDatabase();
    const stmt = database.prepare(`
      INSERT OR REPLACE INTO element_knowledge (
        id, page_fingerprint, element_text, element_type, bbox_summary,
        semantic_role, confidence, learned, action_history
      ) VALUES (
        @id, @page_fingerprint, @element_text, @element_type, @bbox_summary,
        @semantic_role, @confidence, @learned, @action_history
      )
    `);

    const upsertMany = database.transaction((elements: ElementKnowledge[]) => {
      for (const el of elements) {
        stmt.run({
          id: el.id,
          page_fingerprint: el.page_fingerprint,
          element_text: el.element_text,
          element_type: el.element_type,
          bbox_summary: el.bbox_summary,
          semantic_role: el.semantic_role,
          confidence: el.confidence,
          learned: el.learned ? 1 : 0,
          action_history: JSON.stringify(el.action_history),
        });
      }
    });

    upsertMany(Array.from(this.elements.values()));
    logger.debug(
      { count: this.elements.size },
      'Element knowledge persisted to DB.',
    );
  }

  /**
   * 从 SQLite 数据库加载元素知识到内存。
   *
   * 清空当前内存中的元素 Map，用数据库中的数据替换。
   * action_history 字段从 JSON 字符串反序列化。
   *
   * @param db - SQLiteDatabase 实例
   */
  loadFromDB(db: SQLiteDatabase): void {
    const database = db.getDatabase();
    const rows = database
      .prepare(
        `SELECT id, page_fingerprint, element_text, element_type, bbox_summary,
                semantic_role, confidence, learned, action_history
         FROM element_knowledge`,
      )
      .all() as ElementKnowledgeRow[];

    this.elements.clear();

    for (const row of rows) {
      let actionHistory: ElementAction[] = [];
      if (row.action_history) {
        try {
          const parsed: unknown = JSON.parse(row.action_history);
          if (Array.isArray(parsed)) {
            actionHistory = parsed as ElementAction[];
          }
        } catch {
          logger.warn(
            { elementId: row.id },
            'Failed to parse action_history, using empty array.',
          );
        }
      }

      this.elements.set(row.id, {
        id: row.id,
        page_fingerprint: row.page_fingerprint,
        element_text: row.element_text,
        element_type: row.element_type,
        bbox_summary: row.bbox_summary,
        semantic_role: row.semantic_role ?? '',
        confidence: row.confidence ?? 0,
        learned: row.learned === 1,
        action_history: actionHistory,
      });
    }

    logger.debug(
      { count: this.elements.size },
      'Element knowledge loaded from DB.',
    );
  }
}
