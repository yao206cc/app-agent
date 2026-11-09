/**
 * 动作契约（docs/05 §2.1）。
 *
 * 全项目唯一的"动作"定义：target / plan / actions / device 之间传递动作，
 * 只能用本文件的类型。新增设备原语必须同时改三处，见 docs/04 §6.2。
 */

/** 屏幕坐标（像素，原点在左上角）。 */
export type Point = { x: number; y: number };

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

/** 一次可执行的动作（设备原语）。 */
export type Action =
  | { type: 'tap'; point: Point }
  | { type: 'longPress'; point: Point; durationMs: number }
  | { type: 'swipe'; from: Point; to: Point; durationMs: number }
  | { type: 'input'; text: string }
  | { type: 'key'; code: 'back' | 'home' }
  | { type: 'launch'; bundleId: string; ability?: string; uri?: string }
  | { type: 'wait'; ms: number };

/**
 * 需要先定位再执行的动作（selector 级）。
 *
 * 为什么单列一个类型：`Action` 是设备原语，`actions` 包只认设备、不认布局树；
 * 而 selector → 坐标必须读布局树（perception）。解析只能发生在 `runner`
 * （它是唯一同时依赖 device + perception + actions 的包）。
 * 所以 `actions.executeAction` 永远收不到这两种动作，穷尽性不会被破坏。
 */
export type TargetedAction =
  /** 按选择器找到元素中心后点击 */
  | { type: 'tapText'; selector: ElementSelector }
  /**
   * 页面滚动方向：down = 往下看（内容上移，手指上滑）；up = 往回看。
   * distanceRatio 是一次滚动的行程占屏高的比例（0~1）。
   */
  | { type: 'scroll'; direction: 'up' | 'down'; distanceRatio: number };

/** 计划里允许出现的动作：设备原语 + 需要定位的动作。 */
export type PlannedAction = Action | TargetedAction;
