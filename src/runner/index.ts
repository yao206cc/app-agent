/**
 * 执行引擎（最简版，docs/08 §三 阶段 1）。
 *
 * 唯一同时碰 device 和 store 的包（docs/04 §4.2 承重墙 1）。
 * 每步：执行动作（可选）→ 观测 → 落盘；任一步失败立即停并标记 failed。
 */
import type { LayoutNode, PlannedAction, Point, Step } from '../contracts/index.js';
import type { DevicePort } from '../device/port.js';
import { executeAction } from '../actions/index.js';
import { findElementCenter } from '../perception/index.js';
import type { FileStore, RunRecord, StepArtifacts } from '../store/index.js';

/** 步骤契约在 contracts（docs/05 §2.6）；这里转出去，调用方不必知道它搬过家。 */
export type { Step } from '../contracts/index.js';

export interface RunContext {
  run: RunRecord;
  device: DevicePort;
  store: FileStore;
}

export interface StepResult {
  index: number;
  intent: string;
  ok: boolean;
  error?: string;
  artifacts?: StepArtifacts;
}

export interface RunResult {
  runId: string;
  status: 'completed' | 'failed';
  steps: StepResult[];
}

/**
 * 滚动一次固定用这个时长（换算成速度 ≈ 屏高一半 / 2s ≈ 670 px/s，接近 uitest 默认 600）。
 * 太快会被当成 fling 甩过头，太慢会拖长整轮执行。
 */
const SCROLL_DURATION_MS = 2000;
/**
 * 滑动的起止安全区（占屏高比例）。
 *
 * 起点不能贴边：底部 2300~2600 是「全选 / 合计 / 结算」操作栏和 tab bar，
 * 从那里起滑事件落不到列表上，页面纹丝不动（2026-11-09 实测：起点 2419 时购物车不滚）。
 * 所以往下看从 75% 处起滑、到 15% 处收手；往回看反之。
 */
const SCROLL_NEAR_RATIO = 0.75;
const SCROLL_FAR_RATIO = 0.15;
/**
 * selector 级点击之后的稳定等待。
 *
 * 点完立刻取证会拍到 loading 态（转圈/骨架屏），断言必然找不到元素，
 * 把「还没渲染完」判成「功能坏了」（2026-11-09 实测：购物车冷启动约 2~3s 才出内容，docs/10 §十一 #14）。
 * 3s 是技术默认值，与业务无关；要调就调这里，不要下放到 .env。
 */
const SETTLE_MS = 3000;

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 取布局树，取空就等一拍再试一次。
 *
 * 设备忙或页面正在切换时 `dumpLayout` 会返回空；一次失败就落盘等于把设备抖动
 * 判成「页面没渲染出来」（judge 会判 blocked）。重试一次成本很低，且不伪造结论。
 */
async function captureLayout(device: DevicePort): Promise<LayoutNode | null> {
  const first = await device.layout();
  if (first !== null) return first;
  await sleep(SETTLE_MS);
  return device.layout();
}

function screenBounds(layout: LayoutNode | null): LayoutNode['bounds'] {
  if (layout === null) throw new Error('拿不到布局树：无法把 selector 解析成坐标（不猜坐标）');
  return layout.bounds;
}

/**
 * 执行一步动作。
 *
 * selector 级动作（tapText / scroll）在这里解析：runner 是唯一同时依赖
 * device + perception + actions 的包（docs/04 §4.1），解析只能发生在这里。
 * 设备原语直接交给 actions，保持 actions 不认识布局树。
 */
async function performAction(device: DevicePort, action: PlannedAction): Promise<void> {
  switch (action.type) {
    case 'tapText': {
      const layout = await device.layout();
      if (layout === null) throw new Error('拿不到布局树：无法把 selector 解析成坐标（不猜坐标）');
      const point = findElementCenter(layout, action.selector);
      if (point === null) {
        const label = action.selector.text ?? action.selector.type ?? '?';
        throw new Error('按选择器找不到元素「' + label + '」，无法点击');
      }
      await device.tap(point);
      await sleep(SETTLE_MS);
      return;
    }
    case 'scroll': {
      const bounds = screenBounds(await device.layout());
      const height = bounds.bottom - bounds.top;
      const x = Math.round((bounds.left + bounds.right) / 2);
      const near = Math.round(bounds.top + height * SCROLL_NEAR_RATIO);
      const far = Math.round(bounds.top + height * SCROLL_FAR_RATIO);
      // down = 往下看：手指从下往上滑；up = 往回看：手指从上往下滑。
      const startY = action.direction === 'down' ? near : bounds.top + height - (near - bounds.top);
      /** 行程上限：终点不许出屏，也不许越过安全区。 */
      const maxTravel = action.direction === 'down' ? startY - far : near - startY;
      const travel = Math.min(Math.round(height * action.distanceRatio), maxTravel);
      const endY = action.direction === 'down' ? startY - travel : startY + travel;
      const from: Point = { x, y: startY };
      const to: Point = { x, y: endY };
      await device.swipe(from, to, SCROLL_DURATION_MS);
      await sleep(SETTLE_MS);
      return;
    }
    default:
      await executeAction(device, action);
  }
}

export interface RunOptions {
  onStep?: (result: StepResult) => void;
  /**
   * 分段执行时置 false：由调用方在所有分段跑完后统一收尾。
   * cli 需要在定点之间插导航，只能一段一段调 runSteps，不能每段都写 completed。
   */
  finishRun?: boolean;
}

export async function runSteps(
  steps: Step[],
  ctx: RunContext,
  options: RunOptions = {},
): Promise<RunResult> {
  const results: StepResult[] = [];

  for (const step of steps) {
    try {
      if (step.action !== undefined) {
        await performAction(ctx.device, step.action);
      }
      const screenshot = await ctx.device.screenshot();
      const layout = await captureLayout(ctx.device);
      const artifacts = await ctx.store.saveStep(ctx.run, {
        index: step.index,
        intent: step.intent,
        screenshot,
        layout,
      });
      const result: StepResult = { index: step.index, intent: step.intent, ok: true, artifacts };
      results.push(result);
      options.onStep?.(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result: StepResult = { index: step.index, intent: step.intent, ok: false, error: message };
      results.push(result);
      options.onStep?.(result);
      await ctx.store.finish(ctx.run, 'failed');
      return { runId: ctx.run.runId, status: 'failed', steps: results };
    }
  }

  if (options.finishRun ?? true) await ctx.store.finish(ctx.run, 'completed');
  return { runId: ctx.run.runId, status: 'completed', steps: results };
}
