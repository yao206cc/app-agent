/**
 * contracts 包出口（docs/04 §三）。
 *
 * 规则：本包零依赖，只允许相对 import 本包内的文件（docs/05 §五 铁律 2）。
 * 其他包一律从这里取类型：import type { Action } from '../contracts/index.js';
 */

export type { Action, ElementSelector, PlannedAction, Point, TargetedAction } from './action.js';
export type {
  ExploreAnomaly,
  ExploreCandidate,
  ExploreDecision,
  ExploreInventory,
  ExplorePageRecord,
  ExploreSummary,
} from './explore.js';
export type {
  AnchorStatus,
  CoverageAnchor,
  CoverageReport,
  CoverageScope,
  CoverageStatus,
  CoverageVerdict,
  GoalDecision,
  GoalAnchor,
  GoalSpec,
  Requirement,
  RequirementCoverage,
} from './goal.js';
export type { LayoutNode, PageState } from './page-state.js';
export type { Assertion, VerificationPoint } from './point.js';
export type { Step } from './step.js';
export type { TraceDraft, TraceEvent, TraceKind, TraceSink } from './trace.js';
export type { Verdict, VerdictStatus } from './verdict.js';
