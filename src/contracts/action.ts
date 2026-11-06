/**
 * 动作契约（docs/05 §2.1）。
 *
 * 全项目唯一的"动作"定义：target / plan / actions / device 之间传递动作，
 * 只能用本文件的类型。新增动作必须同时改三处，见 docs/04 §6.2。
 */

/** 屏幕坐标（像素，原点在左上角）。 */
export type Point = { x: number; y: number };

/** 一次可执行的动作。 */
export type Action =
  | { type: 'tap'; point: Point }
  | { type: 'longPress'; point: Point; durationMs: number }
  | { type: 'swipe'; from: Point; to: Point; durationMs: number }
  | { type: 'input'; text: string }
  | { type: 'key'; code: 'back' | 'home' }
  | { type: 'launch'; bundleId: string; ability?: string; uri?: string }
  | { type: 'wait'; ms: number };
