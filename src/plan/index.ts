/**
 * 计划生成（docs/05 §3.3 / docs/08 §三 阶段 3）。
 *
 * 纯函数：定点 → 步骤序列，**不碰设备**（docs/04 §4.2 承重墙 3）。
 * 坐标不在这一层解析：PRD 里没有坐标，selector → 坐标是 perception 的活。
 * 本层只把「要做什么」排好序，并记住每条定点占了哪几步，供 judge 归证据。
 */
import type { PlannedAction, Step, VerificationPoint } from '../contracts/index.js';

export interface PointGroup {
  pointId: string;
  title: string;
  priority: VerificationPoint['priority'];
  stepIndexes: number[];
}

export interface PlannedRun {
  steps: Step[];
  groups: PointGroup[];
}

export function describeAction(action: PlannedAction): string {
  switch (action.type) {
    case 'tap':
      return '点击 (' + action.point.x + ',' + action.point.y + ')';
    case 'longPress':
      return '长按 (' + action.point.x + ',' + action.point.y + ') ' + action.durationMs + 'ms';
    case 'swipe':
      return (
        '滑动 (' +
        action.from.x +
        ',' +
        action.from.y +
        ')→(' +
        action.to.x +
        ',' +
        action.to.y +
        ') ' +
        action.durationMs +
        'ms'
      );
    case 'input':
      return '输入「' + action.text + '」';
    case 'key':
      return '按键 ' + action.code;
    case 'launch':
      return '启动 ' + action.bundleId;
    case 'wait':
      return '等待 ' + action.ms + 'ms';
    case 'tapText':
      return '点击「' + (action.selector.text ?? action.selector.type ?? '?') + '」';
    case 'scroll':
      return '滚动 ' + action.direction + ' ' + Math.round(action.distanceRatio * 100) + '%';
  }
}

/**
 * 定点 → 步骤。每条定点固定以一步「观测」收尾：
 * 断言判的是动作之后的样子，没有这一步就没有判据。
 */
export function planPoints(points: VerificationPoint[]): PlannedRun {
  if (points.length === 0) {
    throw new Error('定点为空：没有可执行的步骤（0 条定点跑出来的全绿是假绿）');
  }

  const steps: Step[] = [];
  const groups: PointGroup[] = [];
  let nextIndex = 1;

  for (const point of points) {
    const stepIndexes: number[] = [];
    const push = (intent: string, phase: Step['phase'], action?: PlannedAction): void => {
      const step: Step = { index: nextIndex, intent: '[' + point.id + '] ' + intent, pointId: point.id, phase };
      if (action !== undefined) step.action = action;
      steps.push(step);
      stepIndexes.push(nextIndex);
      nextIndex += 1;
    };

    for (const action of point.precondition) push('前置：' + describeAction(action), 'precondition', action);
    for (const action of point.action) push('动作：' + describeAction(action), 'action', action);
    push('观测：' + point.title, 'observe');

    groups.push({
      pointId: point.id,
      title: point.title,
      priority: point.priority,
      stepIndexes,
    });
  }

  return { steps, groups };
}

/**
 * 单个动作 → 一步（探索路径用，docs/05 §3.7）。
 *
 * 与 planPoints 的分工：探索没有定点、没有断言，「步骤从哪来」由 explore 决定；
 * 但「步骤长什么样」仍然只有 plan 说了算，两条路径共用 runner / store 后半段（docs/04 §5.2）。
 */
export function planAction(index: number, intent: string, action: PlannedAction): Step {
  if (!Number.isInteger(index) || index < 1) {
    throw new Error('步骤序号必须是从 1 开始的整数（对应证据目录 step-001）');
  }
  return { index, intent, action };
}
