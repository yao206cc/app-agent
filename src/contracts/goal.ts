/**
 * 目标驱动探索契约（docs/05 §3.12，阶段 7）。
 *
 * 输入是「要验证什么」（GoalSpec），输出是「覆盖结论」（CoverageVerdict）。
 * 模型只产候选，结论一律由 judge 用 successCriteria 复核（docs/07 准则 1）。
 */
import type { PlannedAction } from './action.js';
import type { ExploreCandidate } from './explore.js';
import type { Assertion } from './point.js';
import type { Verdict } from './verdict.js';

/**
 * 判据锚点（docs/05 §3.12 / docs/09 R25）。
 *
 * 目标点名页面 / 状态时，必须给出「证明当前就在这个页面」的元素。
 * 只做确定性校验：anchor.element 必须能在当前页面观测里找到同名文案。
 */
export interface GoalAnchor {
  /** 页面 / 状态名（人话，如「结算页」「购物车编辑态」） */
  page: string;
  /** 该页独有元素文案：找不到就说明判据不是在目标页面上通过的 */
  element: string;
}

/** 锚点判定：pass 当前页面有锚点元素 / miss 没有 / missing 目标点名了页面但解析没给锚点。 */
export type AnchorStatus = 'pass' | 'miss' | 'missing';

/** 锚点结论（随 CoverageVerdict 落盘）：报告要能看出 verified 是在哪个页面上判的。 */
export interface CoverageAnchor {
  /** 目标声明的页面 / 状态；missing 时没有（解析没给锚点） */
  page?: string;
  /** 该页独有元素文案；missing 时没有 */
  element?: string;
  status: AnchorStatus;
  reason: string;
  /** 唯一性抽检：unique 只在本轮这一页出现 / shared 多页都有 / unknown 没抽检（docs/09 R25） */
  uniqueness?: 'unique' | 'shared' | 'unknown';
  /** shared 时也出现该文案的页面（最多 5 个，标题或指纹前 8 位） */
  sharedPages?: string[];
}

/** 一个可探索的目标：一句话目标或 PRD 拆出来的一条需求。 */
export interface GoalSpec {
  id: string;
  objective: string;
  /** 必须可确定性校验：直接复用 judge 的 Assertion 类型 */
  successCriteria: Assertion[];
  /** 给模型的线索（入口文案 / 页面名），不是硬约束 */
  hints?: string[];
  /** 明确禁止的动作文案（支付 / 下单 / 删除…），命中即丢弃 */
  forbidden?: string[];
  /** 判据锚点：目标点名页面 / 状态时必填（docs/09 R25） */
  anchor?: GoalAnchor;
  source: { kind: 'goal' | 'prd'; ref: string };
}

/** PRD 拆条结果：保留原文，便于人工核对。 */
export interface Requirement {
  id: string;
  /** PRD 原文 */
  text: string;
  /** 预期表现：入口 / 文案 / 状态 / 交互 */
  expectation: string;
  priority: 'P0' | 'P1' | 'P2';
  /** deterministic（有明确文案/元素）/ visual（只能看图）/ manual（需人工） */
  verifiability: 'deterministic' | 'visual' | 'manual';
}

/** 覆盖结论四态（docs/05 §3.12）：不许自创第五态。 */
export type CoverageStatus = 'verified' | 'not-found' | 'blocked' | 'uncertain';

/**
 * 搜索范围：not-found / uncertain 必须带。
 * 报告里原样展示，避免把「没找到」读成「没实现」（docs/09 R22）。
 */
export interface CoverageScope {
  steps: number;
  pages: number;
  /** 试过的入口（动作键），最多保留 20 条 */
  actions: string[];
  /** 本轮出界 / 错误页自恢复次数（docs/05 §3.12）：报告要能看出结论是怎么来的 */
  recoveries?: number;
}

export interface CoverageVerdict {
  goalId: string;
  /** PRD 来源时指回 Requirement.id；一句话目标没有 */
  requirementId?: string;
  objective: string;
  status: CoverageStatus;
  /**
   * 人话理由：只写主因，一句（docs/05 §3.12）。
   * not-found 必须区分「元素不存在」与「存在但文案/状态不符」，并带搜索范围。
   */
  reason: string;
  /** 触发条件明细（步数上限 / 被挡入口 / judge 判据不通过）：blocked 时必给 */
  details?: string[];
  evidence: string[];
  scope?: CoverageScope;
  /** judge 逐条断言的结论，便于复核 */
  verdicts?: Verdict[];
  /** 判据锚点结论：verified 但锚点 miss / missing 时已降级为 uncertain（docs/09 R25） */
  anchor?: CoverageAnchor;
}

/**
 * 需求级覆盖：PRD 里每条需求都要有结论，manual 需求也不许静默消失。
 * 状态按子目标聚合，口径见 docs/05 §3.12。
 */
export interface RequirementCoverage {
  requirementId: string;
  status: CoverageStatus;
  /** 该需求拆出的目标；manual 需求为空数组 */
  goalIds: string[];
  reason: string;
}

/** 一轮覆盖探索的汇总，落盘 coverage.json。 */
export interface CoverageReport {
  runId: string;
  generatedAt: string;
  bundleName: string;
  /** 运行环境；没切环境 / 不知道就不写（不填 unknown 冒充） */
  netEnv?: string;
  source: { kind: 'goal' | 'prd'; ref: string };
  goals: CoverageVerdict[];
  /** PRD 拆条原文：报告要能回答「哪条需求是什么结论」，而不只是列目标 */
  requirements?: Requirement[];
  /** 需求级矩阵：与 requirements 一一对应（manual 需求也在内） */
  requirementCoverage?: RequirementCoverage[];
}

/** 一次目标驱动决策，落盘 goal-decision-<step>.json。 */
export interface GoalDecision {
  stepIndex: number;
  pageSignature: string;
  candidates: ExploreCandidate[];
  /** 确定性挑选后真正执行的动作；模型声称已达成且无候选时不存在 */
  chosen?: PlannedAction;
  reason: string;
  /** 模型名；记忆重放时为 'memory' */
  model: string;
  promptHash: string;
  tokens?: number;
  /** 模型对「当前在哪 / 离目标多远」的判断：只做线索，不是结论 */
  assessment?: string;
  /** 模型声称已达成：只是候选，judge 复核后才算数 */
  goalReached?: boolean;
  /** chosen 来自 data/memory 的成功路径，不是模型 */
  fromMemory?: boolean;
}

