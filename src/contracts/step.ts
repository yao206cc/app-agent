/**
 * 步骤契约（docs/05 §2.6）。
 *
 * plan 的产出、runner 的输入。放在 contracts 而不是 runner：
 * plan 不许依赖 runner（docs/04 §4.1），两边只能共享契约。
 */
import type { PlannedAction } from './action.js';

export interface Step {
  /** 全局序号，从 1 开始，对应证据目录 step-001 */
  index: number;
  /** 人话意图，写进证据与报告 */
  intent: string;
  /** 省略表示「只观测不操作」，用于断言前的取证步 */
  action?: PlannedAction;
  /** 来自哪条定点；手工步骤为 undefined */
  pointId?: string;
  /** 该步属于定点的哪一段 */
  phase?: 'precondition' | 'action' | 'observe';
}
