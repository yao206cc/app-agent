/**
 * git diff 取文本（docs/05 §3.3.3 intake 边界）。
 *
 * `target/diff.ts` 只吃字符串；执行 git、选仓库、选范围都在这里。
 * 这样 target 不依赖文件系统、不知道分支名，换仓库只换 CLI 参数。
 */
import { execFile } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 20000;
/** diff 可能很大（整包重构），给 20MB 上限；超了是输入选错，不是要截断。 */
const MAX_BUFFER = 20 * 1024 * 1024;
const ERROR_SNIPPET = 200;

export interface DiffIntakeOptions {
  /** 仓库路径（`git -C <repo>`） */
  repo: string;
  /** git 的 revision range，如 `HEAD~1..HEAD`；不填则看工作区 */
  range?: string;
  /** 只看暂存区（`git diff --staged`），与 range 互斥 */
  staged?: boolean;
  /** 路径过滤（`git diff ... -- <path>`），可重复；真实提交常把代码和文档混在一起 */
  paths?: string[];
  timeoutMs?: number;
}

export interface DiffSource {
  text: string;
  /** 写进定点 source.ref：`<repo>/<range>` 或 `<repo>/worktree` */
  ref: string;
}

function runGit(repo: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', repo, ...args],
      { timeout: timeoutMs, maxBuffer: MAX_BUFFER, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error !== null) {
          const reason = error instanceof Error ? error.message : String(error);
          const detail = stderr.trim().slice(0, ERROR_SNIPPET);
          reject(new Error('git 失败（git -C ' + repo + ' ' + args.join(' ') + '）：' + reason + (detail === '' ? '' : ' / ' + detail)));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * 取一次改动的 unified diff。
 * 空 diff 一律报错：0 条定点会被误当成「改动没问题」。
 */
export async function readDiff(options: DiffIntakeOptions): Promise<DiffSource> {
  if (options.range !== undefined && options.staged === true) {
    throw new Error('--range 与 --staged 互斥：只能选一种改动范围');
  }
  const rangeArgs =
    options.range !== undefined ? ['diff', options.range] : options.staged === true ? ['diff', '--staged'] : ['diff', 'HEAD'];
  const paths = options.paths ?? [];
  const args = paths.length === 0 ? rangeArgs : [...rangeArgs, '--', ...paths];
  const text = await runGit(options.repo, args, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (text.trim() === '') {
    const scope = paths.length === 0 ? '' : '（路径 ' + paths.join(', ') + '）';
    const hint = options.range !== undefined ? '该范围' + scope + '没有改动' : '工作区' + scope + '没有未提交改动';
    throw new Error('diff 为空：' + hint + '（检查 --repo / --range / --staged / --path）');
  }
  const suffix = options.range ?? (options.staged === true ? 'staged' : 'worktree');
  const pathTag = paths.length === 0 ? '' : ' [' + paths.join(',') + ']';
  return { text, ref: options.repo + '/' + suffix + pathTag };
}
