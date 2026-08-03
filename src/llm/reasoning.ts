import type OpenAI from 'openai';

import type { LLMClient } from './client.js';
import type {
  CandidateAction,
  CuriosityScores,
  Decision,
  PageDescription,
} from '../types.js';
import { logger } from '../logger.js';

/**
 * 危险动作关键词列表。
 *
 * 当候选动作的 target 命中以下任一关键词时，视为高风险动作，
 * 在决策后通过 {@link applyRiskPenalty} 降权，避免误触发敏感操作
 * （如支付、退出登录、删除数据等）。
 */
const DANGEROUS_KEYWORDS: readonly string[] = [
  '支付',
  '付款',
  '退出',
  '注销',
  '删除',
  '清除',
  '提交订单',
  '确认支付',
  '登出',
  '退出登录',
];

/**
 * 探索决策上下文。
 *
 * 由调用方（如 Explorer）组装并传入 {@link ReasoningEngine.decide}，
 * 提供当前页面、候选动作、历史摘要与探索进度等信息。
 */
export interface DecideContext {
  /** 当前页面描述（来自视觉模型） */
  pageDesc: PageDescription;
  /** 候选动作列表（通常由 {@link generateCandidates} 生成） */
  candidates: CandidateAction[];
  /** 最近 N 步动作历史摘要文本（来自 HistoryStore.getRecentSummary） */
  recentHistory: string;
  /** 已访问页面数 */
  visitedCount: number;
  /** 当前步数（从 1 开始计数） */
  step: number;
  /** 最大步数 */
  maxSteps: number;
  /** 当前探索深度（从 0 开始） */
  depth: number;
  /** 最大探索深度 */
  maxDepth: number;
}

/**
 * 构建探索决策 prompt（中文）。
 *
 * 将当前状态、页面描述、动作历史、候选动作组装为 prompt，
 * 要求模型基于四维好奇心评分（novelty / info_gain / business / risk）
 * 选出最高分动作，并以 JSON 形式返回（结构对齐 {@link Decision} 类型）。
 *
 * @param ctx - 决策上下文
 * @returns 组装完成的 prompt 文本
 */
function buildExplorePrompt(ctx: DecideContext): string {
  // 格式化页面元素列表
  const elementsText = ctx.pageDesc.elements.length
    ? ctx.pageDesc.elements
        .map((el, idx) => {
          const [x, y, w, h] = el.bbox;
          return `  [${idx}] type=${el.type} text="${el.text}" bbox=[${x},${y},${w},${h}]`;
        })
        .join('\n')
    : '  (无可识别元素)';

  const pageDescription = [
    `page_type: ${ctx.pageDesc.page_type}`,
    `visible_text: ${ctx.pageDesc.visible_text}`,
    'elements:',
    elementsText,
  ].join('\n');

  // 格式化候选动作列表
  const candidatesText = ctx.candidates.length
    ? ctx.candidates
        .map((c, idx) => {
          const parts: string[] = [`  [${idx}] action=${c.action}`];
          if (c.target) parts.push(`target="${c.target}"`);
          if (c.bbox) parts.push(`bbox=[${c.bbox.join(',')}]`);
          if (c.direction) parts.push(`direction=${c.direction}`);
          if (c.text !== undefined) parts.push(`text="${c.text}"`);
          return parts.join(' ');
        })
        .join('\n')
    : '  (无候选动作)';

  return `你是一个移动 app 自动测试 agent。你的目标是自主探索 app，尽可能覆盖更多页面。

当前状态：
- 已访问页面数: ${ctx.visitedCount}
- 当前步数: ${ctx.step}/${ctx.maxSteps}
- 当前深度: ${ctx.depth}/${ctx.maxDepth}
- 当前页面类型: ${ctx.pageDesc.page_type}

当前页面描述：
${pageDescription}

最近动作历史：
${ctx.recentHistory || '(无历史)'}

候选动作：
${candidatesText}

请评估每个候选动作的好奇心分数（1-10），选择分数最高的动作执行。

评分维度：
- novelty（新颖性，1-10）：目标页面/元素是否从未见过
- info_gain（信息增益，1-10）：点了能发现新东西吗
- business（业务相关性，1-10）：看起来像核心功能入口吗
- risk（风险，1-10）：操作危险吗（支付/退出/删除等高风险），越高越不选

选择策略：优先选择 novelty + info_gain + business 高、risk 低的动作。若已访问页面较多，可适当降低 novelty 权重，关注未覆盖的业务路径。

输出 JSON（严格遵循以下结构，action 字段为对象）：
{
  "action": {
    "action": "动作类型（tap/swipe/back/wait/input）",
    "target": "目标元素描述",
    "bbox": [x, y, w, h],
    "direction": "滑动方向（swipe 时填 up/down/left/right，其他动作省略）",
    "text": "输入文本（input 时填，其他动作省略）"
  },
  "reasoning": "选择理由（简明中文说明）",
  "curiosity_score": 8,
  "scores": {"novelty": 9, "info_gain": 8, "business": 7, "risk": 2}
}

注意：
- action 字段是对象（含 action/target/bbox/direction/text 子字段），不是字符串。
- 仅从候选动作中选择，不要凭空创造动作。
- 仅输出 JSON，不要包含其他说明文字。`;
}

/**
 * 从页面描述生成候选动作列表。
 *
 * 生成规则：
 * 1. 为页面中每个可交互元素生成一个 tap 候选动作
 *    （button / card / tab / input / image / text / link 均生成）。
 * 2. 总是添加 swipe up / swipe down 候选（页面可能需要滚动查看更多内容）。
 * 3. 总是添加 back 候选（返回上一级）。
 * 4. 不添加 wait 候选（除非后续特殊情况显式追加）。
 *
 * @param pageDesc - 当前页面描述
 * @returns 候选动作数组
 */
export function generateCandidates(pageDesc: PageDescription): CandidateAction[] {
  const candidates: CandidateAction[] = [];

  // 1. 为每个可交互元素生成 tap 候选
  for (const el of pageDesc.elements) {
    candidates.push({
      action: 'tap',
      target: el.text || el.type,
      bbox: [...el.bbox] as [number, number, number, number],
    });
  }

  // 2. 总是添加 swipe up / swipe down 候选（用于滚动发现更多内容）
  candidates.push({ action: 'swipe', direction: 'up' });
  candidates.push({ action: 'swipe', direction: 'down' });

  // 3. 总是添加 back 候选
  candidates.push({ action: 'back' });

  return candidates;
}

/**
 * 判断目标文本是否含危险关键词。
 *
 * @param target - 候选动作目标描述（通常是元素 text）
 * @returns 命中危险关键词返回 true，否则 false
 */
export function isDangerous(target: string): boolean {
  if (!target) return false;
  return DANGEROUS_KEYWORDS.some((kw) => target.includes(kw));
}

/**
 * 对决策结果应用危险动作降权。
 *
 * 若 `decision.action.target` 命中危险关键词：
 * - 将 `scores.risk` 强制设为 9（保留 10 给真正不可逆操作的空间）。
 * - 重新计算 `curiosity_score` 为 `novelty + info_gain + business - risk * 2`，
 *   并钳制到 [1, 10] 区间。risk 高时显著降低总分，但仍保留基础探索价值。
 *
 * 本方法不修改 action 本身，仅调整评分，由调用方决定是否真正执行。
 *
 * @param decision - LLM 返回的原始决策
 * @returns 降权后的决策（返回新对象，避免外部副作用）
 */
export function applyRiskPenalty(decision: Decision): Decision {
  const target = decision.action.target ?? '';
  if (!isDangerous(target)) {
    return { ...decision, scores: { ...decision.scores } };
  }

  const scores: CuriosityScores = { ...decision.scores, risk: 9 };
  const adjustedScore = Math.max(
    1,
    Math.min(10, scores.novelty + scores.info_gain + scores.business - scores.risk * 2),
  );

  logger.warn(
    {
      target,
      originalScore: decision.curiosity_score,
      adjustedScore,
      originalRisk: decision.scores.risk,
    },
    'Dangerous action detected, applying risk penalty.',
  );

  return {
    ...decision,
    scores,
    curiosity_score: adjustedScore,
  };
}

/**
 * 探索决策引擎。
 *
 * 封装「组装 prompt → 调用 LLM → 解析 JSON → 危险动作降权」的完整流程。
 * 由 Explorer 在每一步探索时调用 {@link decide} 获取下一步动作。
 */
export class ReasoningEngine {
  /**
   * @param client - 已配置好 reasoningModel 的 {@link LLMClient} 实例
   */
  constructor(private readonly client: LLMClient) {}

  /**
   * 基于当前上下文决策下一步动作。
   *
   * 流程：
   * 1. 使用 {@link buildExplorePrompt} 组装中文 prompt。
   * 2. 构造 system + user messages，调用 `client.chatForJSON<Decision>`。
   * 3. 对返回的 Decision 应用 {@link applyRiskPenalty} 降权危险动作。
   * 4. 记录决策日志，返回最终 Decision。
   *
   * @param context - 决策上下文
   * @returns 经过危险降权后的决策结果
   */
  async decide(context: DecideContext): Promise<Decision> {
    const prompt = buildExplorePrompt(context);
    const messages: OpenAI.ChatCompletionMessageParam[] = [
      {
        role: 'system',
        content:
          '你是一个移动 app 自动测试 agent 的决策模块。严格按照用户指令的 JSON schema 输出，不要输出多余内容。',
      },
      { role: 'user', content: prompt },
    ];

    logger.debug(
      {
        step: context.step,
        candidateCount: context.candidates.length,
        pageType: context.pageDesc.page_type,
      },
      'Calling reasoning LLM for decision.',
    );

    const decision = await this.client.chatForJSON<Decision>(messages);
    const penalized = applyRiskPenalty(decision);

    logger.info(
      {
        step: context.step,
        action: penalized.action.action,
        target: penalized.action.target,
        curiosity_score: penalized.curiosity_score,
        scores: penalized.scores,
      },
      'Decision made.',
    );

    return penalized;
  }
}
