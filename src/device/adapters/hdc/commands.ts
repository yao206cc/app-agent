/**
 * hdc 命令拼装（命令来源：docs/10 §三/§五/§六/§七/§八）。
 *
 * 只拼参数，不执行；执行在 driver.ts。
 * 设备端路径写死在这里，是因为 hdc 只允许 /data/local/tmp/（docs/10 §6.1/§7.1），
 * 属于 device 包内的具名常量，符合 AGENTS.md §3.3 的例外。
 */
import type { Point } from '../../../contracts/index.js';

/** 设备端固定文件名：覆盖写，不累积垃圾（docs/10 §6.3）。 */
export const REMOTE_SCREENSHOT = '/data/local/tmp/agent_shot.png';
export const REMOTE_LAYOUT = '/data/local/tmp/agent_layout.json';

/** uitest uiInput swipe 的速度合法区间（docs/10 §八）。 */
const MIN_SWIPE_VELOCITY = 200;
const MAX_SWIPE_VELOCITY = 40000;

export function listTargetsArgs(): string[] {
  return ['list', 'targets', '-v'];
}

/**
 * 查前台应用（docs/10 §4.5）。
 *
 * 用 `-l`（只 dump mission list）而不是 `-a`（全量）：真机实测 0.35s vs 2s+，
 * 而两者都带 `state #FOREGROUND`。探索每步都要查一次，差 5 倍会直接拖长整轮。
 */
export function missionListArgs(): string[] {
  return ['shell', 'aa', 'dump', '-l'];
}

/** 查应用进程号（hilog 按 pid 过滤用，docs/05 §3.6）。 */
export function pidOfArgs(bundleId: string): string[] {
  return ['shell', 'pidof', bundleId];
}

/**
 * 应用进程最近日志里的 URL（docs/05 §3.6）。
 * -x 非阻塞读完退出；-P 只取该进程；-e 只取含 URL 的行。
 * 真机实测（2026-11-16）：0.2s / 35 行 / 19KB，可放进前置检查。
 */
export function recentUrlLogArgs(pid: string): string[] {
  return ['shell', 'hilog', '-x', '-P', pid, '-e', 'https?://'];
}

/**
 * 给设备端 shell 加引号（单引号包裹，内部单引号按 POSIX 规则转义）。
 *
 * 为什么必须加：`hdc shell <cmd>` 会把参数拼成一条命令，交给设备端 shell 再解析一遍。
 * 深链里的 `params={"category":"jump",...}` 会被花括号展开（`{a,b}` → `a b`），
 * 真机实测变成 `params=category:jump`，App 侧路由报 JSON 解析失败、页面停在首页，
 * 而 `aa start` 仍返回 `start ability successfully.`（2026-11-10 实测，docs/10 §4.4）。
 */
export function quoteForDeviceShell(value: string): string {
  return "'" + value.split("'").join("'\\''") + "'";
}

export function startArgs(bundleId: string, ability?: string, uri?: string): string[] {
  /**
   * `-b` 一律带上：只给 `-U` 时 aa start 走隐式匹配，多个 App 声明同一 scheme 时
   * 真机弹「选择打开方式」，后续取证全落在系统弹窗上（2026-11-10 实测，docs/10 §4.4）。
   */
  const args = ['shell', 'aa', 'start', '-b', bundleId];
  if (ability !== undefined) args.push('-a', ability);
  if (uri !== undefined) args.push('-U', quoteForDeviceShell(uri));
  return args;
}

/**
 * 真机实测（2026-11-06）：`aa force-stop -b <bundle>` 报 10104002，
 * `aa help` 的签名是 `force-stop <bundle-name>`（位置参数）。
 */
export function forceStopArgs(bundleId: string): string[] {
  return ['shell', 'aa', 'force-stop', bundleId];
}

/** 查包信息，用于取 mainElementName（默认入口 Ability）。 */
export function bundleDumpArgs(bundleId: string): string[] {
  return ['shell', 'bm', 'dump', '-n', bundleId];
}

export function screenCapArgs(): string[] {
  return ['shell', 'uitest', 'screenCap', '-p', REMOTE_SCREENSHOT];
}

export function dumpLayoutArgs(): string[] {
  return ['shell', 'uitest', 'dumpLayout', '-p', REMOTE_LAYOUT];
}

/** 参数顺序：file recv <设备端> <本地>（真机实测可用，docs/10 §6.3）。 */
export function fileRecvArgs(remotePath: string, localPath: string): string[] {
  return ['file', 'recv', remotePath, localPath];
}

export function clickArgs(point: Point): string[] {
  return ['shell', 'uitest', 'uiInput', 'click', String(point.x), String(point.y)];
}

/** longClick 不接受时长参数（docs/10 §八）。 */
export function longClickArgs(point: Point): string[] {
  return ['shell', 'uitest', 'uiInput', 'longClick', String(point.x), String(point.y)];
}

/** 把 durationMs 换算成速度 px/s，并夹到 200–40000（docs/05 §3.2.1）。 */
export function swipeVelocity(from: Point, to: Point, durationMs: number): number {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const seconds = Math.max(durationMs, 1) / 1000;
  const raw = Math.round(distance / seconds);
  return Math.min(MAX_SWIPE_VELOCITY, Math.max(MIN_SWIPE_VELOCITY, raw));
}

export function swipeArgs(from: Point, to: Point, durationMs: number): string[] {
  return [
    'shell',
    'uitest',
    'uiInput',
    'swipe',
    String(from.x),
    String(from.y),
    String(to.x),
    String(to.y),
    String(swipeVelocity(from, to, durationMs)),
  ];
}

/** 2055 = Backspace（docs/10 §八）。 */
const KEY_DELETE_CODE = '2055';

/**
 * 退格走 uinput，不走 uitest：2026-11-10 真机实测 `uitest uiInput keyEvent 2055`
 * 在 H5 输入框上不生效（键盘已弹出、焦点也在框内，连按 10 次值不变），
 * 而 `uinput -K -d 2055` 每次删一个字符。
 */
export function keyEventArgs(code: 'back' | 'home' | 'delete'): string[] {
  if (code === 'delete') return ['shell', 'uinput', '-K', '-d', KEY_DELETE_CODE];
  return ['shell', 'uitest', 'uiInput', 'keyEvent', code === 'back' ? 'Back' : 'Home'];
}

/**
 * 文本同样要给设备端 shell 加引号：密码 / 账号里出现空格或特殊字符时，
 * 不加引号会被设备端 shell 拆成多个参数（与 -U 的坑同源，docs/10 §4.4）。
 */
export function inputTextArgs(point: Point, text: string): string[] {
  return [
    'shell',
    'uitest',
    'uiInput',
    'inputText',
    String(point.x),
    String(point.y),
    quoteForDeviceShell(text),
  ];
}
