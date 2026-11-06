/**
 * 适配器注册（docs/04 §6.1：新增设备 = 实现 DevicePort + 在这里注册）。
 *
 * 阶段 1 只注册 hdc；appium 在 docs/06 S2 迁移，未迁移前显式报错，不静默降级。
 */
import type { DevicePort } from './port.js';
import { HdcDevice } from './adapters/hdc/driver.js';

export type AdapterKind = 'hdc' | 'appium';

export interface AdapterOptions {
  hdcPath: string;
  timeoutMs: number;
}

export function createDevice(kind: AdapterKind, options: AdapterOptions): DevicePort {
  switch (kind) {
    case 'hdc':
      return new HdcDevice({ hdcPath: options.hdcPath, timeoutMs: options.timeoutMs });
    case 'appium':
      throw new Error('appium 适配器尚未迁移（docs/06 S2），当前只支持 hdc');
  }
}
