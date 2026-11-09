/**
 * 打开被测应用、清掉冷启动系统弹窗、按文案导航（阶段 1/2 实测结论，docs/10）。
 *
 * 为什么单独一个文件：弹窗是模态的，dumpLayout 只返回弹窗节点，业务文案全部消失，
 * 不点掉它后面所有断言都会「找不到元素」。这类「会话准备」不属于任何业务包。
 */
import type { AppConfig } from '../config/index.js';
import type { ElementSelector, Point } from '../contracts/index.js';
import type { DevicePort } from '../device/port.js';
import { logger } from '../logger/index.js';
import { findElementCenter } from '../perception/index.js';

const SYSTEM_DIALOG_BUTTON = '知道了';
const SETTLE_MS = 3000;

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface OpenAppOptions {
  /**
   * 默认 true：先 force-stop 再 launch。
   *
   * 真机实测（2026-11-09）：不强杀时 `aa start` 会恢复上次停留的页面，
   * 上一轮停在「订单填写」，下一轮第一步「点击购物车」就找不到底部 tab bar（docs/10 §十一 #18）。
   */
  coldStart?: boolean;
}

export async function openApp(
  device: DevicePort,
  app: AppConfig['app'],
  options: OpenAppOptions = {},
): Promise<void> {
  if (options.coldStart !== false) {
    await device.forceStop(app.bundleName);
    logger.info('已强杀 ' + app.bundleName + '（冷启动，起点与上次运行无关）');
  }
  await device.launch(app.bundleName, app.ability, app.uri);
  await sleep(SETTLE_MS);

  const layout = await device.layout();
  if (layout === null) {
    logger.warn('启动后拿不到布局树，跳过系统弹窗检查');
    return;
  }
  const button = findElementCenter(layout, { text: SYSTEM_DIALOG_BUTTON, type: 'Button' });
  if (button === null) return;

  await device.tap(button);
  await sleep(SETTLE_MS);
  logger.warn('已关闭系统弹窗「' + SYSTEM_DIALOG_BUTTON + '」(' + button.x + ',' + button.y + ')');
}

/**
 * 按文案点一次，把页面导航到定点所在位置（如底部「购物车」）。
 * 这是 cli 层的导航辅助：plan 不许碰设备（docs/04 §4.2），坐标解析只能在这里做。
 */
export async function tapByText(
  device: DevicePort,
  text: string,
  region?: ElementSelector['region'],
): Promise<Point> {
  const layout = await device.layout();
  if (layout === null) throw new Error('拿不到布局树，无法按文案「' + text + '」导航');

  const selector: ElementSelector = { text };
  if (region !== undefined) selector.region = region;
  const point = findElementCenter(layout, selector);
  if (point === null) {
    const where = region === undefined ? '' : '（区域 ' + region + '）';
    throw new Error('布局树里找不到文案「' + text + '」' + where + '，无法导航');
  }

  await device.tap(point);
  await sleep(SETTLE_MS);
  return point;
}
