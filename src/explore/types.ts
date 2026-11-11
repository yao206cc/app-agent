/**
 * 探索路径的内部类型（docs/05 §3.7）。
 *
 * 落盘产物（ExploreDecision / ExploreInventory）在 contracts；
 * 这里只放「跑起来才存在」的输入输出，别让 contracts 变成杂物间。
 */
import type { ExploreCandidate, GoalSpec, LayoutNode } from '../contracts/index.js';

/**
 * 一次观测。
 *
 * 为什么不是完整 PageState：探索决策只吃布局树与指纹，截图由 runner 取证时再拍，
 * 决策阶段多拍一张既慢又没人看（docs/05 §3.7「v1 不用视觉输入」）。
 */
export interface ExploreObservation {
  signature: string;
  layout: LayoutNode | null;
  /** 页面标题（顶部区域第一段非空文案）：只做标签，帮模型判断「当前在哪」 */
  title?: string;
}

/** 走过的一步：用于让模型知道「哪条路已经走过、结果是什么」。 */
export interface ExploreHistoryEntry {
  stepIndex: number;
  /** 动作执行前的页面指纹 */
  pageSignature: string;
  /** 动作键（tapText:我的 / key:back / scroll:down） */
  actionKey: string;
  /** 动作执行后的页面指纹；执行失败时不存在 */
  nextSignature?: string;
}

/**
 * 受控出界的动作白名单（docs/05 §3.7）。
 *
 * 出界期间模型仍可出候选，但只放行「选一张图 / 确认 / 返回」这三类语义：
 * allow 命中才留，deny 优先拒绝（属性 / 详细信息 / 编辑 / 分享 / 更多…）。
 */
export interface OffAppFilter {
  allowTexts: string[];
  denyTexts: string[];
  /** 本步是否还允许「点一张图」（无文案图片类元素）；由调用方按预算算好 */
  allowImageTap: boolean;
}

/** 出界上下文：既给 prompt（说明当前不在被测 App），也给 parse（白名单）。 */
export interface OffAppContext extends OffAppFilter {
  /** 前台包名：写进 prompt，让模型知道自己在哪个系统应用里 */
  packageName: string;
  /** 本次出界第几步 / 上限：提示模型「快到头了，该返回」 */
  steps: number;
  maxSteps: number;
}

export interface DecideInput {
  stepIndex: number;
  observation: ExploreObservation;
  /** 最近若干步（调用方截断，避免 prompt 无限长） */
  history: ExploreHistoryEntry[];
  /** 本页已试过的动作键：模型据此避开重复 */
  tried: string[];
  /** 受控出界上下文；在 App 内决策时不存在（docs/05 §3.7） */
  offApp?: OffAppContext;
}

/** 决策来源的原始产出：只有候选，没有结论（docs/07 准则 1）。 */
export interface DecideResult {
  candidates: ExploreCandidate[];
  reason: string;
  promptHash: string;
  /** 服务端返回 usage 时才有 */
  tokens?: number;
  /** 重放时页面指纹与记录不一致，但目标仍可执行（docs/05 §3.7） */
  pageMismatch?: boolean;
}

/** 决策来源：模型 / 重放，两种实现同一个接口（准则 3）。 */
export interface Decider {
  /** 写进决策日志：模型名，或 'replay' */
  readonly model: string;
  decide(input: DecideInput): Promise<DecideResult>;
}

/** 目标驱动决策的输入：好奇心输入 + 目标 + 记忆线索（docs/05 §3.12）。 */
export interface GoalDecideInput extends DecideInput {
  goal: GoalSpec;
  /** 记忆线索：上次达成路径的下一步 / 已知入口（只影响先试哪条路，不改判据） */
  memoryHints?: string[];
}

/** 目标驱动决策的产出：候选 + 模型对「当前在哪 / 是否达成」的判断（都只是线索）。 */
export interface GoalDecideResult extends DecideResult {
  assessment: string;
  /** 模型声称已达成：judge 复核后才算数（docs/07 准则 1） */
  goalReached: boolean;
}

export interface GoalDecider {
  readonly model: string;
  decide(input: GoalDecideInput): Promise<GoalDecideResult>;
}
