/**
 * 动作原语（docs/04 §三：平台无关，落到 DevicePort 上）。
 *
 * 这一层只做「语义 → 设备调用」的翻译，不含任何业务判断。
 * 新增动作要同时改 contracts / actions / device 三处（docs/04 §6.2）。
 */
import type { Action, Point } from '../contracts/index.js';
import type { DevicePort } from '../device/port.js';

/** 契约里有、但设备端口还接不住的动作，必须显式报错，不许静默跳过。 */
export class UnsupportedActionError extends Error {
  readonly actionType: string;

  constructor(actionType: string, reason: string) {
    super('动作 ' + actionType + ' 暂不支持：' + reason);
    this.name = 'UnsupportedActionError';
    this.actionType = actionType;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function tap(device: DevicePort, point: Point): Promise<void> {
  await device.tap(point);
}

export async function longPress(device: DevicePort, point: Point, durationMs: number): Promise<void> {
  await device.longPress(point, durationMs);
}

export async function swipe(
  device: DevicePort,
  from: Point,
  to: Point,
  durationMs: number,
): Promise<void> {
  await device.swipe(from, to, durationMs);
}

export async function key(device: DevicePort, code: 'back' | 'home'): Promise<void> {
  await device.key(code);
}

export async function launch(
  device: DevicePort,
  bundleId: string,
  ability?: string,
  uri?: string,
): Promise<void> {
  await device.launch(bundleId, ability, uri);
}

export async function wait(ms: number): Promise<void> {
  await sleep(ms);
}

/** 契约动作 → 设备原语。新增动作类型时这里必须同步，否则 tsc 会报穷尽性错误。 */
export async function executeAction(device: DevicePort, action: Action): Promise<void> {
  switch (action.type) {
    case 'tap':
      await tap(device, action.point);
      return;
    case 'longPress':
      await longPress(device, action.point, action.durationMs);
      return;
    case 'swipe':
      await swipe(device, action.from, action.to, action.durationMs);
      return;
    case 'key':
      await key(device, action.code);
      return;
    case 'launch':
      await launch(device, action.bundleId, action.ability, action.uri);
      return;
    case 'wait':
      await wait(action.ms);
      return;
    case 'input':
      throw new UnsupportedActionError(
        'input',
        'DevicePort 没有输入方法（docs/05 §3.1），阶段 1 不实现；已登记 docs/09',
      );
  }
}
