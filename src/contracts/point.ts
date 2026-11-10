/**
 * 定点与断言契约（docs/05 §2.3 / §2.4）。
 *
 * 定点是"要验证什么"，断言是"凭什么算通过"。
 * 来源（手写 / PRD / diff）不同，输出类型相同，plan 不用改。
 */

import type { ElementSelector, PlannedAction } from './action.js';

/** 断言。确定性断言优先，visual 必须带置信度。 */
export type Assertion =
  | { kind: 'element-exists'; selector: ElementSelector }
  | { kind: 'text-equals'; selector: ElementSelector; expected: string }
  | { kind: 'text-contains'; selector: ElementSelector; expected: string }
  | { kind: 'log-contains'; pattern: string; channel?: string }
  | { kind: 'no-error-log'; channels?: string[] }
  | { kind: 'visual'; prompt: string; expected: string };

/** 一条定点：前置动作 → 验证动作 → 断言。 */
export interface VerificationPoint {
  id: string;
  title: string;
  /** 来源：手写 / PRD / 代码改动 */
  source: { kind: 'manual' | 'prd' | 'diff'; ref: string };
  /** 前置条件：到达目标页面前要做的事（可含 selector 级动作） */
  precondition: PlannedAction[];
  /** 验证动作：真正要执行的操作（可含 selector 级动作） */
  action: PlannedAction[];
  /** 断言：判断通过与否的条件 */
  assertions: Assertion[];
  priority: 'P0' | 'P1' | 'P2';
  /**
   * 数据态 id（docs/05 §3.5）。这条定点只有在某个数据状态下才有意义时必填，如「结算页无赠金」。
   * 只写 id，不写构造方式：构造方式在知识库（data/states/）里，换环境 / 换账号只改知识库。
   */
  dataState?: string;
}
