/**
 * 探索路径（docs/05 §3.7，阶段 6）。
 *
 * 唯一允许 LLM 参与决策的位置：读观测 → 出候选 → 确定性挑一个 → 交给 plan / runner。
 * 本包不碰 device、不碰 store（docs/04 §4.1）：观测由 cli 传进来，落盘由 cli 调 store。
 */
import type { ExploreCandidate, ExploreDecision, GoalDecision } from '../contracts/index.js';
import { actionKeyOf } from './parse.js';
import type { DecideInput, Decider, GoalDecideInput, GoalDecider } from './types.js';

export type {
  DecideInput,
  DecideResult,
  Decider,
  ExploreHistoryEntry,
  ExploreObservation,
  GoalDecideInput,
  GoalDecideResult,
  GoalDecider,
} from './types.js';
export { createModelDecider } from './decide.js';
export type { ModelDeciderOptions } from './decide.js';
export { createGoalDecider } from './goal-decide.js';
export type { GoalDeciderOptions } from './goal-decide.js';
export { parseGoalDecision } from './goal-parse.js';
export type { ParsedGoalDecision } from './goal-parse.js';
export { buildGoalPrompt, describeAssertion } from './goal-prompt.js';
export type { GoalPrompt } from './goal-prompt.js';
export { createReplayDecider } from './replay.js';
export { actionKeyOf, NoCandidateError, parseCandidates, parseDecision } from './parse.js';
export type { ParseOptions, ParsedDecision } from './parse.js';
export { buildDecisionPrompt } from './prompt.js';
export type { DecisionPrompt } from './prompt.js';
export { createInventory } from './inventory.js';
export type { InventoryBuilder, RecordPageInput } from './inventory.js';

/**
 * 从候选里挑一个能执行的：跳过本页已试过的，取分数最高的。
 * 全试过返回 null —— 由调用方决定「回上一页」还是收尾（docs/05 §3.7 重复守卫）。
 */
export function chooseCandidate(
  candidates: ExploreCandidate[],
  tried: ReadonlySet<string>,
): ExploreCandidate | null {
  for (const candidate of candidates) {
    if (!tried.has(actionKeyOf(candidate.action))) return candidate;
  }
  return null;
}

/**
 * 一次决策：模型出候选 → 确定性挑一个 → 组装落盘记录。
 * 返回 null = 本页已无新动作（模型没给新候选，或候选全试过）。
 */
export async function decideStep(
  decider: Decider,
  input: DecideInput,
  tried: ReadonlySet<string>,
): Promise<ExploreDecision | null> {
  const result = await decider.decide(input);
  const chosen = chooseCandidate(result.candidates, tried);
  if (chosen === null) return null;
  const decision: ExploreDecision = {
    stepIndex: input.stepIndex,
    pageSignature: input.observation.signature,
    candidates: result.candidates,
    chosen: chosen.action,
    reason: result.reason,
    model: decider.model,
    promptHash: result.promptHash,
  };
  if (result.tokens !== undefined) decision.tokens = result.tokens;
  if (result.pageMismatch === true) decision.pageMismatch = true;
  return decision;
}

/**
 * 一次目标决策：模型出候选 + 判断 → 确定性挑一个 → 组装落盘记录。
 *
 * 返回的 decision 一定存在；chosen 不存在表示「模型声称已达成且没有下一步」，
 * 由调用方交给 judge 复核（不许直接把 goalReached 当结论）。
 */
export async function decideGoalStep(
  decider: GoalDecider,
  input: GoalDecideInput,
  tried: ReadonlySet<string>,
): Promise<GoalDecision> {
  const result = await decider.decide(input);
  const chosen = chooseCandidate(result.candidates, tried);
  const decision: GoalDecision = {
    stepIndex: input.stepIndex,
    pageSignature: input.observation.signature,
    candidates: result.candidates,
    reason: result.reason,
    model: decider.model,
    promptHash: result.promptHash,
    goalReached: result.goalReached,
  };
  if (result.assessment !== '') decision.assessment = result.assessment;
  if (chosen !== null) decision.chosen = chosen.action;
  if (result.tokens !== undefined) decision.tokens = result.tokens;
  return decision;
}

