/**
 * 执行引擎（最简版，docs/08 §三 阶段 1）。
 *
 * 唯一同时碰 device 和 store 的包（docs/04 §4.2 承重墙 1）。
 * 每步：执行动作（可选）→ 观测 → 落盘；任一步失败立即停并标记 failed。
 */
import type { LayoutNode, PlannedAction, Point, Step, TraceSink } from '../contracts/index.js';
import type { DevicePort } from '../device/port.js';
import { executeAction } from '../actions/index.js';
import { findBlockingOverlay, findElementCenter, flatten, signatureOf } from '../perception/index.js';
import { describeAction } from '../plan/index.js';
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
  /** 取证时做的事（关闭浮层等），与 run.json 的 notes 同源 */
  notes?: string[];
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

/**
 * 取证稳定性：layout → screenshot → layout，两棵树签名一致才算「同一时刻」。
 *
 * 为什么必须做：先截图再取树，中间隔约 2s；页面正在加载时截图是转圈、树已是完整页面，
 * 视觉断言看图和确定性断言看树会得出相反结论（2026-11-09 实测：step-015，docs/10 §十一 #16）。
 */
const STABLE_ROUNDS = 3;
const STABLE_WAIT_MS = 1000;
/** 一次取证最多关几轮浮层：关掉一个又弹一个时不死循环。 */
const MAX_DISMISS_ROUNDS = 2;
/** 动作被浮层吞掉后最多重试几次：只重试一次，避免「点一下弹一次」时死循环。 */
const MAX_ACTION_RETRIES = 1;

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

/** 浮层关闭配置（docs/05 §3.3.2）。不给 = 不处理浮层，保持旧行为。 */
export interface OverlayOptions {
  /** 关闭文案（.env 的 DISMISS_TEXTS） */
  dismissTexts: string[];
  /** 断言里出现这些文案时，说明浮层是被测对象，不关 */
  keepTexts: string[];
}

export interface RunOptions {
  onStep?: (result: StepResult) => void;
  /** 运行日志出口（docs/05 §3.10）：动作 / 观测事件，cli 接到 trace.jsonl */
  onEvent?: TraceSink;
  /**
   * 分段执行时置 false：由调用方在所有分段跑完后统一收尾。
   * cli 需要在定点之间插导航，只能一段一段调 runSteps，不能每段都写 completed。
   */
  finishRun?: boolean;
  /** 取证前关浮层；不给就不关 */
  overlay?: OverlayOptions;
}

interface Capture {
  png: Buffer;
  layout: LayoutNode | null;
  stable: boolean;
}

/**
 * 取证：layout → screenshot → layout，两次签名一致才算「同一时刻」。
 * 不一致就重来（最多 3 轮）；仍不一致返回 stable=false，由 judge 判 blocked。
 */
async function captureStable(device: DevicePort): Promise<Capture> {
  let last: Capture | null = null;
  for (let round = 0; round < STABLE_ROUNDS; round += 1) {
    const before = await captureLayout(device);
    const png = await device.screenshot();
    const after = await captureLayout(device);
    const stable = before !== null && after !== null && signatureOf(before) === signatureOf(after);
    last = { png, layout: after, stable };
    if (stable) return last;
    await sleep(STABLE_WAIT_MS);
  }
  if (last === null) throw new Error('取证失败：一轮都没跑完（不应发生）');
  return last;
}

function describeOverlay(texts: string[]): string {
  return texts.length === 0 ? '（浮层无文案）' : texts.join(' / ');
}

/**
 * 取证前把遮挡层关掉。
 *
 * 关不掉就抛错：带着遮挡取证，judge 会按布局树判 pass、人眼看截图却对不上，
 * 这种「假绿」比直接失败更糟（AGENTS §6.6 不许吞错误）。
 */
async function dismissOverlay(
  device: DevicePort,
  options: OverlayOptions,
  notes: string[],
  keepExact: string[],
): Promise<boolean> {
  let dismissed = false;
  for (let round = 0; round < MAX_DISMISS_ROUNDS; round += 1) {
    const layout = await device.layout();
    if (layout === null) return dismissed;
    const hit = findBlockingOverlay(layout, options.dismissTexts);
    if (hit === null) return dismissed;
    const kept = hit.overlay.texts.find((text) => options.keepTexts.some((keep) => text.includes(keep)));
    if (kept !== undefined) {
      notes.push('浮层疑似被测对象（含「' + kept + '」），未关闭');
      return dismissed;
    }
    // 动作就是点浮层里的按钮（如「开卡结算(2)」）：关掉等于把动作目标删了。只做精确匹配。
    const targeted = hit.overlay.texts.find((text) => keepExact.includes(text));
    if (targeted !== undefined) {
      notes.push('浮层是本步动作的目标（「' + targeted + '」），未关闭');
      return dismissed;
    }
    if (hit.target === null) {
      throw new Error(
        '页面被浮层遮挡且找不到关闭方式：' +
          describeOverlay(hit.overlay.texts) +
          '；请把关闭文案加进 .env 的 DISMISS_TEXTS',
      );
    }
    await device.tap(hit.target.point);
    await sleep(SETTLE_MS);
    notes.push('关闭浮层：' + hit.target.reason);
    dismissed = true;
  }
  return dismissed;
}

/** 本步动作要点的文案：与浮层文案完全一致时不关浮层（docs/05 §3.3.2 保护规则 2）。 */
function actionKeepTexts(action: PlannedAction): string[] {
  if (action.type !== 'tapText' || action.selector.text === undefined) return [];
  return [action.selector.text];
}

/**
 * 动作目标是否还在当前页面上。
 *
 * 关掉浮层后目标消失 = 动作其实已经生效（弹层只是拦了一下，关掉后 App 自己继续走）。
 * 2026-11-09 实测：点「结算」弹会员卡浮层，点 X 关掉后 App 直接进结算页，
 * 这时再重试点击只会「找不到元素」把好步骤判成失败。
 */
async function actionTargetExists(device: DevicePort, action: PlannedAction): Promise<boolean> {
  if (action.type !== 'tapText') return false;
  const layout = await device.layout();
  if (layout === null) return false;
  return findElementCenter(layout, action.selector) !== null;
}

/**
 * 执行动作，并处理「动作被浮层吞掉」。
 *
 * 真机实测（run-20261109-164215-896 step-015）：点「结算」弹出会员卡浮层，这次点击被浮层吃掉，
 * 结算根本没发生，后面的结算定点判的其实是购物车页。所以动作后仍有遮挡 = 动作被吞 → 关掉重试一次。
 */
async function runAction(
  device: DevicePort,
  action: PlannedAction,
  options: OverlayOptions,
  notes: string[],
): Promise<void> {
  const keepExact = actionKeepTexts(action);
  for (let attempt = 0; attempt <= MAX_ACTION_RETRIES; attempt += 1) {
    await dismissOverlay(device, options, notes, keepExact);
    await performAction(device, action);
    const swallowed = await dismissOverlay(device, options, notes, keepExact);
    if (!swallowed) return;
    if (attempt >= MAX_ACTION_RETRIES) return;
    if (!(await actionTargetExists(device, action))) {
      notes.push('浮层关闭后动作目标已消失（动作已生效），不重试');
      return;
    }
    notes.push('动作被浮层吞掉，重试一次');
  }
}

export async function runSteps(
  steps: Step[],
  ctx: RunContext,
  options: RunOptions = {},
): Promise<RunResult> {
  const results: StepResult[] = [];
  let previousSignature: string | undefined;

  for (const step of steps) {
    // 放在 try 外面：步骤失败时也要把「取证前关过浮层」这类痕迹带出去，否则排查时看不到画面被动过
    const notes: string[] = [];
    try {
      const actionStartedAt = Date.now();
      let actionError: string | undefined;
      try {
        if (options.overlay === undefined) {
          if (step.action !== undefined) await performAction(ctx.device, step.action);
        } else {
          if (step.action !== undefined) await runAction(ctx.device, step.action, options.overlay, notes);
          // 取证前再确认一次：动作后新弹的浮层不能进证据（docs/05 §3.3.2）
          await dismissOverlay(ctx.device, options.overlay, notes, []);
        }
      } catch (error) {
        actionError = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        // 动作失败也要留痕：日志里看不到「试过但炸了」，排查时只能猜
        if (step.action !== undefined) {
          const actionEvent = {
            kind: 'action' as const,
            step: step.index,
            action: describeAction(step.action),
            ok: actionError === undefined,
            ms: Date.now() - actionStartedAt,
          };
          options.onEvent?.(
            actionError === undefined ? actionEvent : { ...actionEvent, error: actionError },
          );
        }
      }
      const captureStartedAt = Date.now();
      const capture = await captureStable(ctx.device);
      const captureMs = Date.now() - captureStartedAt;
      const unstable = capture.layout !== null && !capture.stable;
      if (unstable) {
        notes.push('取证期间页面仍在变化（' + STABLE_ROUNDS + ' 轮布局树签名不一致）');
      }
      const signature = capture.layout === null ? undefined : signatureOf(capture.layout);
      const observeEvent = {
        kind: 'observe' as const,
        step: step.index,
        layoutNodes: capture.layout === null ? 0 : flatten(capture.layout).length,
        ms: captureMs,
        changed: signature !== undefined && previousSignature !== undefined && signature !== previousSignature,
      };
      options.onEvent?.(
        signature === undefined ? observeEvent : { ...observeEvent, page: signature },
      );
      if (signature !== undefined) previousSignature = signature;
      const artifacts = await ctx.store.saveStep(ctx.run, {
        index: step.index,
        intent: step.intent,
        screenshot: capture.png,
        layout: capture.layout,
        notes,
        unstable,
      });
      const result: StepResult = { index: step.index, intent: step.intent, ok: true, artifacts };
      if (notes.length > 0) result.notes = notes;
      results.push(result);
      options.onStep?.(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result: StepResult = { index: step.index, intent: step.intent, ok: false, error: message };
      if (notes.length > 0) result.notes = notes;
      results.push(result);
      options.onStep?.(result);
      await ctx.store.finish(ctx.run, 'failed');
      return { runId: ctx.run.runId, status: 'failed', steps: results };
    }
  }

  if (options.finishRun ?? true) await ctx.store.finish(ctx.run, 'completed');
  return { runId: ctx.run.runId, status: 'completed', steps: results };
}
