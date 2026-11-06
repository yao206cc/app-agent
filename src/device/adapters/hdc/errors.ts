/**
 * hdc 错误分类（错误码来源：docs/10 §5.3，真机核对于 2026-11-06）。
 *
 * 目的：把设备返回的八位错误码翻译成「人话 + 下一步动作」，
 * 否则用户会把「设备锁屏」当成代码 bug。
 */

export type HdcErrorCode =
  | 'device-not-found'
  | 'device-offline'
  | 'bundle-not-found'
  | 'ability-not-found'
  | 'ability-not-exported'
  | 'device-locked'
  | 'not-developer-mode'
  | 'queue-busy'
  | 'command-failed'
  | 'internal';

interface ErrorHint {
  code: HdcErrorCode;
  hint: string;
}

const AA_CODES: Record<string, ErrorHint> = {
  '10104001': { code: 'ability-not-found', hint: '指定的 ability 不存在，检查 APP_ABILITY' },
  '10103601': { code: 'bundle-not-found', hint: '指定的 bundleName 不存在或包没装，检查 APP_BUNDLE_NAME' },
  '10104002': { code: 'bundle-not-found', hint: '查不到该包信息，检查 APP_BUNDLE_NAME 是否拼错' },
  '10103001': { code: 'ability-not-exported', hint: '该 ability 未 exported，把 APP_ABILITY 留空走默认入口' },
  '10103101': { code: 'bundle-not-found', hint: '隐式启动找不到匹配应用：本机实测 aa start 必须带 -a（docs/10 §4.3）' },
  '10106102': { code: 'device-locked', hint: '设备锁屏，请先解锁再重跑' },
  '10106101': { code: 'queue-busy', hint: '上一个 ability 还没启动完，等 1s 重试一次' },
  '10106001': { code: 'not-developer-mode', hint: '设备不在开发者模式' },
  '10108101': { code: 'internal', hint: '系统内部错误，原样上报，不重试' },
};

export class HdcError extends Error {
  readonly code: HdcErrorCode;
  /** 设备原始输出，排障时原样贴出来，不许吞 */
  readonly raw: string;

  constructor(code: HdcErrorCode, message: string, raw = '') {
    super(message);
    this.name = 'HdcError';
    this.code = code;
    this.raw = raw;
  }
}

/** 从 aa 子命令输出里识别错误码；认不出来返回 null。 */
export function classifyAaFailure(output: string): HdcError | null {
  const matched = /Error Code:(\d{8})/.exec(output);
  if (matched === null) return null;
  const hit = AA_CODES[matched[1]];
  if (hit === undefined) {
    return new HdcError('command-failed', 'aa 命令失败，错误码 ' + matched[1], output);
  }
  return new HdcError(hit.code, hit.hint + '（错误码 ' + matched[1] + '）', output);
}
