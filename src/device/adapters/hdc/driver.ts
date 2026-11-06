/**
 * 鸿蒙 hdc 适配器（命令与约束见 docs/10）。
 *
 * 只做 IO：不认识业务，不读 env，不写日志（docs/04 §4.2 承重墙 4）。
 * 三处平台能力差异按 docs/05 §3.2.1 显式处理，不许悄悄忽略。
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LayoutNode, Point } from '../../../contracts/index.js';
import type { DevicePort, DeviceTarget } from '../../port.js';
import { HdcError, classifyAaFailure } from './errors.js';
import { parseLayout } from './layout.js';
import {
  REMOTE_LAYOUT,
  REMOTE_SCREENSHOT,
  bundleDumpArgs,
  clickArgs,
  dumpLayoutArgs,
  fileRecvArgs,
  keyEventArgs,
  listTargetsArgs,
  longClickArgs,
  screenCapArgs,
  startArgs,
  swipeArgs,
} from './commands.js';

export interface HdcDriverOptions {
  hdcPath: string;
  timeoutMs: number;
}

interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

const MAIN_ELEMENT_PATTERN = /"mainElementName"\s*:\s*"([^"]+)"/;

export class HdcDevice implements DevicePort {
  readonly kind = 'hdc' as const;

  private readonly options: HdcDriverOptions;
  private serial = '';

  constructor(options: HdcDriverOptions) {
    this.options = options;
  }

  async connect(target: DeviceTarget): Promise<void> {
    const result = await this.exec(listTargetsArgs());
    const rows = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .map((line) => line.split(/\s+/));
    const hit = rows.find((row) => row[0] === target.serial);
    if (hit === undefined) {
      throw new HdcError(
        'device-not-found',
        '找不到设备 ' + target.serial + '：hdc list targets -v 里没有这个 connect-key',
        result.stdout,
      );
    }
    const state = hit[2] ?? 'Unknown';
    if (state !== 'Connected') {
      throw new HdcError(
        'device-offline',
        '设备 ' + target.serial + ' 当前状态是 ' + state + '，只有 Connected 才能用',
        result.stdout,
      );
    }
    this.serial = target.serial;
  }

  /** hdc 没有「断开单台设备」的概念：USB 拔线，无线用 hdc tconn <key> -remove。 */
  async disconnect(): Promise<void> {
    this.serial = '';
  }

  async screenshot(): Promise<Buffer> {
    await this.shell(screenCapArgs());
    const local = join(tmpdir(), 'agent-shot-' + Date.now() + '.png');
    await this.recv(REMOTE_SCREENSHOT, local);
    return readFile(local);
  }

  async tap(point: Point): Promise<void> {
    await this.shell(clickArgs(point));
  }

  /** hdc 的 longClick 不接受时长：durationMs 在这里被忽略（docs/05 §3.2.1）。 */
  async longPress(point: Point, _durationMs: number): Promise<void> {
    await this.shell(longClickArgs(point));
  }

  async swipe(from: Point, to: Point, durationMs: number): Promise<void> {
    await this.shell(swipeArgs(from, to, durationMs));
  }

  async key(code: 'back' | 'home'): Promise<void> {
    await this.shell(keyEventArgs(code));
  }

  /**
   * 启动 App。
   * 真机实测（2026-11-06）：只给 -b 会报 10103101（隐式启动失败），
   * 所以 ability 留空时先查 mainElementName 再显式带上 -a（docs/10 §4.3）。
   */
  async launch(bundleId: string, ability?: string, uri?: string): Promise<void> {
    const resolvedAbility =
      uri === undefined && ability === undefined
        ? await this.resolveMainElement(bundleId)
        : ability;
    const result = await this.exec(startArgs(bundleId, resolvedAbility, uri));
    const output = result.stdout + result.stderr;
    const failure = classifyAaFailure(output);
    if (failure !== null) throw failure;
    if (!output.includes('start ability successfully')) {
      throw new HdcError('command-failed', 'aa start 没有返回成功标志：' + bundleId, output);
    }
  }

  async layout(): Promise<LayoutNode | null> {
    await this.shell(dumpLayoutArgs());
    const local = join(tmpdir(), 'agent-layout-' + Date.now() + '.json');
    await this.recv(REMOTE_LAYOUT, local);
    const text = await readFile(local, 'utf8');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new HdcError('command-failed', '布局树不是合法 JSON：' + local);
    }
    return parseLayout(raw);
  }

  /** 鸿蒙当前拿不到前台应用（docs/05 §3.2），返回 null，不猜。 */
  async foreground(): Promise<{ bundleId: string; ability?: string } | null> {
    return null;
  }

  private async resolveMainElement(bundleId: string): Promise<string> {
    const result = await this.exec(bundleDumpArgs(bundleId));
    const matched = MAIN_ELEMENT_PATTERN.exec(result.stdout);
    if (matched === null) {
      throw new HdcError(
        'ability-not-found',
        '取不到 ' + bundleId + ' 的 mainElementName：请在 .env 里显式配置 APP_ABILITY',
        result.stdout,
      );
    }
    return matched[1];
  }

  private async shell(args: string[]): Promise<string> {
    const result = await this.exec(args);
    const output = result.stdout + result.stderr;
    if (result.code !== 0) {
      throw new HdcError('command-failed', 'hdc 命令失败（exit ' + result.code + '）：' + args.join(' '), output);
    }
    const failure = classifyAaFailure(output);
    if (failure !== null) throw failure;
    if (/\berror:/i.test(output)) {
      throw new HdcError('command-failed', 'hdc 命令返回错误：' + args.join(' '), output);
    }
    return output;
  }

  private async recv(remotePath: string, localPath: string): Promise<void> {
    const result = await this.exec(fileRecvArgs(remotePath, localPath));
    const output = result.stdout + result.stderr;
    if (!output.includes('FileTransfer finish')) {
      throw new HdcError('command-failed', '回传失败：' + remotePath + ' → ' + localPath, output);
    }
  }

  private exec(args: string[]): Promise<CommandResult> {
    const full = this.serial === '' ? args : ['-t', this.serial, ...args];
    return new Promise<CommandResult>((resolve, reject) => {
      execFile(
        this.options.hdcPath,
        full,
        { timeout: this.options.timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error !== null && typeof error.code === 'string') {
            reject(
              new HdcError(
                'command-failed',
                '执行 hdc 失败：' + error.message + '（检查 HDC_PATH 或 hdc 是否在 PATH）',
                String(stderr),
              ),
            );
            return;
          }
          const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
          resolve({ stdout: String(stdout), stderr: String(stderr), code });
        },
      );
    });
  }
}
