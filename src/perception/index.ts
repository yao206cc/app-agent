/**
 * perception 包出口（docs/04 §三 / docs/08 §三 阶段 2）。
 *
 * 职责：观测 → PageState（截图 + 布局树 + 指纹）。
 * 截图落盘由构造时注入的 sink 完成：本包不许依赖 store（docs/04 §4.1）。
 */
import type { PageState } from '../contracts/index.js';
import type { DevicePort } from '../device/port.js';
import { signatureOf } from './fingerprint.js';
import { readPngSize } from './png.js';

/** 把截图存到某处，返回本地路径。谁注入谁负责落盘。 */
export type ScreenshotSink = (png: Buffer) => Promise<string>;

export interface Perceiver {
  observe(device: DevicePort): Promise<PageState>;
}

export interface PerceiverOptions {
  saveScreenshot: ScreenshotSink;
  /** 便于测试注入固定时间；不给就用当前时间 */
  now?: () => Date;
}

export function createPerceiver(options: PerceiverOptions): Perceiver {
  const now = options.now ?? ((): Date => new Date());
  return {
    async observe(device: DevicePort): Promise<PageState> {
      const png = await device.screenshot();
      const size = readPngSize(png);
      if (size === null) throw new Error('截图不是合法 PNG，读不到宽高（不许伪造尺寸）');
      const path = await options.saveScreenshot(png);
      const layout = await device.layout();
      return {
        signature: signatureOf(layout),
        screenshot: { path, width: size.width, height: size.height },
        layout,
        capturedAt: now().toISOString(),
      };
    },
  };
}

/** 元素选择与定位在支撑模块 selector（perception 与 judge 共用一份实现）。 */
export {
  centerOf,
  extractElements,
  findByText,
  findElementCenter,
  findBlockingOverlay,
  findDismissTarget,
  flatten,
  matchSelector,
  regionOf,
  toElement,
} from '../selector/index.js';
export type { DismissTarget, Overlay, OverlayHit, Region, UiElement } from '../selector/index.js';
export { normalizeText, signatureOf } from './fingerprint.js';
export { readPngSize } from './png.js';
export type { PngSize } from './png.js';

