/**
 * 设备端口（docs/05 §3.1）。
 *
 * 换设备 = 换本接口的实现，其余包不动（docs/04 §6.1）。
 * 本包只认协议，不认业务：这里不许出现购物车、商品、订单之类的词。
 */
import type { LayoutNode, Point } from '../contracts/index.js';

export interface DeviceTarget {
  serial: string;
  /** 可选的额外参数，由适配器解释 */
  options?: Record<string, string>;
}

export interface DevicePort {
  /** 适配器类型，用于日志与报告 */
  readonly kind: 'hdc' | 'appium';

  /** 连接指定设备 */
  connect(target: DeviceTarget): Promise<void>;
  disconnect(): Promise<void>;

  /** 截图，返回 PNG buffer */
  screenshot(): Promise<Buffer>;

  /** 点击坐标 */
  tap(point: Point): Promise<void>;

  /**
   * 长按。
   * 注意：hdc 适配器的 `uitest uiInput longClick` 不接受时长参数，
   * 该实现会忽略 durationMs（docs/05 §3.2.1）。
   */
  longPress(point: Point, durationMs: number): Promise<void>;

  /**
   * 滑动。
   * 注意：hdc 适配器的 `uitest uiInput swipe` 第 5 参是速度（px/s，200–40000），
   * 实现内部按 durationMs 换算，并夹到合法区间（docs/05 §3.2.1）。
   */
  swipe(from: Point, to: Point, durationMs: number): Promise<void>;

  /**
   * 系统按键。
   * delete = 退格（清空输入框用）：hdc 走 `uinput -K -d 2055`，
   * `uitest uiInput keyEvent 2055` 在 H5 输入框上无效（2026-11-10 真机实测，docs/10 §八）。
   */
  key(code: 'back' | 'home' | 'delete'): Promise<void>;

  /**
   * 在坐标处输入文本：先点该坐标再输入（hdc 的 inputText 语义）。
   * 不支持时抛错，不许静默忽略。
   */
  input(point: Point, text: string): Promise<void>;

  /** 启动 App。ability / uri 留空时由适配器决定默认入口 */
  launch(bundleId: string, ability?: string, uri?: string): Promise<void>;

  /** 强杀 App（重置状态用；不支持时抛错，不许静默忽略） */
  forceStop(bundleId: string): Promise<void>;

  /** 导出布局树（不支持时返回 null） */
  layout(): Promise<LayoutNode | null>;

  /** 当前前台应用（鸿蒙当前不可用，返回 null；见 docs/05 §3.2） */
  foreground(): Promise<{ bundleId: string; ability?: string } | null>;

  /**
   * 应用进程最近出现过的域名，时间顺序（旧 → 新）；不支持 / 取不到时返回 null。
   * 只用于「环境观测」这类证据，不参与判定（docs/07 准则 4）。
   */
  recentHosts(bundleId: string): Promise<string[] | null>;
}
