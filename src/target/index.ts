/**
 * target 包出口（docs/04 §三）。
 *
 * 职责：把「要验证什么」变成 VerificationPoint[]。
 * 主路径是 PRD（docs/09 Q4），手写 YAML 降级为可选；两条路径输出同一个类型，plan 不用改。
 */
export { parsePrd, stripCodeFence } from './prd.js';
export type { ParsePrdOptions } from './prd.js';
export { PointSchemaError, parsePoints } from './schema.js';
