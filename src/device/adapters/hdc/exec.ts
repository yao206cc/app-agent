/**
 * hdc 进程调用（driver 与设备发现共用）。
 *
 * 抽出来的理由：设备发现也要跑 hdc，但不该为此复制一份 execFile，
 * 也不该为了「列设备」去实现一个假的 DevicePort。
 */
import { execFile } from 'node:child_process';
import { HdcError } from './errors.js';

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** 单次 hdc 调用。超时与缓冲上限由调用方给，不在这里猜。 */
export function runHdc(
  hdcPath: string,
  timeoutMs: number,
  args: string[],
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve, reject) => {
    execFile(
      hdcPath,
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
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

