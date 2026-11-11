/**
 * target 包出口（docs/04 §三）。
 *
 * 职责：把「要验证什么」变成 VerificationPoint[]。
 * 主路径是 PRD（docs/09 Q4），阶段 5 补 diff；手写 YAML 降级为可选。
 * 三条路径输出同一个类型，plan 不用改。
 */
export { parseDiff } from './diff.js';
export { parsePrd } from './prd.js';
export { parseGoal, parseRequirements } from './goal.js';
export type { GoalParseOptions, PrdGoals } from './goal.js';
/** 模型 JSON 围栏剥离与 judge 共用一份，避免两份实现漂移（实现已上移到 inference）。 */
export { stripCodeFence } from '../inference/index.js';
export type { ParsePrdOptions } from './prd.js';
export type { ParseDiffOptions } from './diff.js';
/** parseAction 也对外：探索重放要校验 decision 文件里的动作（docs/05 §3.7） */
export {
  PointSchemaError,
  parseAction,
  parseAssertion,
  parseGoalSpec,
  parsePoints,
  parseRequirementGoals,
} from './schema.js';
export type { RequirementGoals } from './schema.js';
