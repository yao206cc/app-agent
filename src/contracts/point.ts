/**
 * 定点与断言契约（docs/05 §2.3 / §2.4）。
 *
 * 定点是"要验证什么"，断言是"凭什么算通过"。
 * 来源（手写 / PRD / diff）不同，输出类型相同，plan 不用改。
 */

import type { Action } from './action.js';

/** 元素选择器。优先用文案 + 相对位置，避免依赖不稳定的元素 id。 */
export interface ElementSelector {
  /** 元素文案（精确或包含） */
  text?: string;
  /** 元素类型，如 Button / Text */
  type?: string;
  /** 相对位置约束，用于区分同名元素 */
  region?: 'top' | 'bottom' | 'left' | 'right' | 'center';
  /** 第几个匹配项（默认 0） */
  index?: number;
}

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
  /** 前置条件：到达目标页面前要做的事 */
  precondition: Action[];
  /** 验证动作：真正要执行的操作 */
  action: Action[];
  /** 断言：判断通过与否的条件 */
  assertions: Assertion[];
  priority: 'P0' | 'P1' | 'P2';
}
