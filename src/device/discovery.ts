/**
 * 设备选择（docs/05 §3.4）。
 *
 * 三层优先级：CLI `--device` > `.env` 的 DEVICE_SERIAL > 自动发现（USB 优先）。
 * 自动发现**不做交互式选择**：脚本里会卡住，且「人等回车」不可复现。
 */
import { runHdc } from './adapters/hdc/exec.js';
import { parseTargets, type DeviceEntry } from './adapters/hdc/targets.js';

export type DeviceSource = 'cli' | 'env' | 'auto';

export interface DeviceChoice {
  serial: string;
  source: DeviceSource;
  transport?: string;
}

export interface SelectDeviceInput {
  /** CLI 显式指定（最高优先级） */
  cli?: string;
  /** .env 的 DEVICE_SERIAL */
  env?: string;
  /** hdc list targets -v 的解析结果 */
  entries: DeviceEntry[];
}

/** 选不出来时必须报错，不许静默换设备。 */
export class DeviceSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceSelectionError';
  }
}

function describe(entries: DeviceEntry[]): string {
  return entries.map((entry) => entry.key + '（' + entry.transport + '）').join('、');
}

function pickExplicit(
  key: string,
  source: DeviceSource,
  alive: DeviceEntry[],
): DeviceChoice {
  const hit = alive.find((entry) => entry.key === key);
  if (hit !== undefined) return { serial: hit.key, source, transport: hit.transport };
  const candidates = alive.length === 0 ? '当前没有 Connected 设备' : '候选 ' + describe(alive);
  throw new DeviceSelectionError(
    (source === 'cli' ? '--device ' : 'DEVICE_SERIAL=') + key + ' 不可用：' + candidates,
  );
}

export function selectDevice(input: SelectDeviceInput): DeviceChoice {
  const alive = input.entries.filter((entry) => entry.state === 'Connected');

  const cli = input.cli?.trim();
  if (cli !== undefined && cli !== '') return pickExplicit(cli, 'cli', alive);

  const env = input.env?.trim();
  if (env !== undefined && env !== '') return pickExplicit(env, 'env', alive);

  if (alive.length === 0) {
    throw new DeviceSelectionError(
      '没有 Connected 设备：请连接设备并开启 USB 调试（hdc list targets -v）',
    );
  }

  const usb = alive.filter((entry) => entry.transport === 'USB');
  if (usb.length === 1) return { serial: usb[0].key, source: 'auto', transport: 'USB' };
  if (usb.length > 1) {
    throw new DeviceSelectionError(
      '有 ' + usb.length + ' 台 USB 设备，无法自动选择：' + describe(usb) + '；请用 --device <connect-key> 指定',
    );
  }

  const tcp = alive.filter((entry) => entry.transport === 'TCP');
  if (tcp.length === 1) return { serial: tcp[0].key, source: 'auto', transport: 'TCP' };
  if (tcp.length > 1) {
    throw new DeviceSelectionError(
      '有 ' + tcp.length + ' 台无线设备，无法自动选择：' + describe(tcp) + '；请用 --device <connect-key> 指定',
    );
  }

  throw new DeviceSelectionError(
    '设备连接方式无法识别：' + describe(alive) + '；请用 --device <connect-key> 指定',
  );
}

/** 跑一次 hdc list targets -v 并解析。 */
export async function discoverDevices(options: {
  hdcPath: string;
  timeoutMs: number;
}): Promise<DeviceEntry[]> {
  const result = await runHdc(options.hdcPath, options.timeoutMs, ['list', 'targets', '-v']);
  return parseTargets(result.stdout);
}

