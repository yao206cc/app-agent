/**
 * 登录（人工代理，docs/05 §3.9）。
 *
 * 为什么在 cli 而不是 actions / device：登录要认「账号框 / 密码框 / 协议勾选框」这些
 * 业务语义，还要读凭据；actions 只认坐标与文本，device 更不许懂业务（docs/04 §4.3）。
 *
 * 边界（写死在代码里，不靠调用方自觉）：
 * - 命中验证码 / 短信 / 风控文案 → 立即 blocked，不重试、不绕过
 * - 账号密码错误 → failed，不重试（避免锁号）
 * - 密码只进内存：日志、会话文件、run.json 里都不许出现
 *
 * 真机教训（2026-11-10）：键盘弹出会把 H5 页面顶上去，**输入框坐标会变**。
 * 所以每次点击 / 输入前都重新 dump 布局树定位，不许复用上一次的坐标。
 */
import type { LayoutNode, Point } from '../contracts/index.js';
import type { DevicePort } from '../device/port.js';
import { logger } from '../logger/index.js';
import { centerOf, flatten, matchSelector } from '../selector/index.js';
import { tapByText } from './app-session.js';

/** 点击后等页面切换：与导航等待同源（实测切页 2~3s 才出内容）。 */
const SETTLE_MS = 3000;
/** 输入后等键盘 / 校验回填：太短会读到还没更新的输入框。 */
const INPUT_SETTLE_MS = 1500;
/** 清空账号框时多按几次退格：退格到空后再按无副作用，留余量比少按安全。 */
const CLEAR_MARGIN = 5;
/** 退格上限：防止异常页面（如焦点落在长文本上）退格几百次。 */
const MAX_CLEAR_BACKSPACES = 60;
/** 等焦点上限：点完输入框到键盘弹出有动画，1.5s 不够稳（2026-11-10 真机实测）。 */
const FOCUS_TIMEOUT_MS = 4000;
const FOCUS_POLL_MS = 400;
/** 清空尝试次数：第一次没清干净就重新点一次再退格，两次都不行才判阻塞。 */
const CLEAR_ATTEMPTS = 2;

export interface LoginAccount {
  pin: string;
  password: string;
}

export interface LoginOptions {
  account: LoginAccount;
  /** 登录入口文案，顺序 = 点击顺序（从冷启动首页开始） */
  entryTexts: string[];
  /** 提交按钮文案 */
  submitText: string;
  /** 登录态特征（LOGIN_MARKERS）：命中即未登录 */
  loginMarkers: string[];
  /** 验证码 / 风控文案：登录后命中即 blocked */
  challengeTexts: string[];
}

/** 结果只有四种：已登录 / 登录成功 / 阻塞（要人工）/ 失败（凭据或页面不对）。 */
export type LoginOutcome =
  | { status: 'already-logged-in' }
  | { status: 'logged-in' }
  | { status: 'blocked'; reason: string }
  | { status: 'failed'; reason: string };

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 命中第一条就够：同一类问题不重复报，报告里也好读（与 preflight 同源）。 */
function firstHit(root: LayoutNode, texts: string[]): string | null {
  for (const text of texts) {
    if (matchSelector(root, { text }).length > 0) return text;
  }
  return null;
}

/** 输入框按屏幕从上到下排序：第 1 个是账号，第 2 个是密码（不靠占位文案，避免文案改版）。 */
function inputFields(root: LayoutNode): LayoutNode[] {
  return flatten(root)
    .filter((node) => node.type === 'TextInput')
    .sort((left, right) => left.bounds.top - right.bounds.top);
}

/** 重新 dump 一次，取第 index 个输入框的当前中心点（键盘弹出后坐标会变）。 */
async function fieldPoint(device: DevicePort, index: number): Promise<Point | null> {
  const layout = await device.layout();
  if (layout === null) return null;
  const field = inputFields(layout)[index];
  return field === undefined ? null : centerOf(field);
}

/**
 * 执行登录。调用方负责：设备已连接、App 已冷启动、环境已切好。
 * 本函数不写会话文件（落盘归 demo-login，便于「登录成功」与「记住会话」分开验证）。
 */
export async function login(device: DevicePort, options: LoginOptions): Promise<LoginOutcome> {
  if (options.loginMarkers.length === 0) {
    return { status: 'blocked', reason: 'LOGIN_MARKERS 未配置：判断不了登录态（docs/05 §3.4）' };
  }

  const first = await device.layout();
  if (first === null) return { status: 'blocked', reason: '拿不到布局树：设备可能掉线，或 App 不在前台' };
  if (firstHit(first, options.loginMarkers) === null) return { status: 'already-logged-in' };

  for (const text of options.entryTexts) {
    await tapByText(device, text);
    logger.info('登录：点击「' + text + '」');
  }

  const form = await device.layout();
  if (form === null) return { status: 'blocked', reason: '登录页拿不到布局树' };
  const fields = inputFields(form);
  if (fields.length < 2) {
    return {
      status: 'blocked',
      reason: '登录页只找到 ' + fields.length + ' 个输入框（需要账号 + 密码两个）：入口文案可能不对，或 App 改版',
    };
  }

  const fillProblem = await fillCredentials(device, options.account);
  if (fillProblem !== null) return { status: 'blocked', reason: fillProblem };

  await checkAgreement(device);

  const submit = await findSubmitPoint(device, options.submitText);
  if (submit === null) {
    return { status: 'blocked', reason: '登录页找不到提交按钮「' + options.submitText + '」' };
  }
  await device.tap(submit);
  await sleep(SETTLE_MS);

  const after = await device.layout();
  if (after === null) return { status: 'blocked', reason: '登录后拿不到布局树：设备可能掉线' };

  const challenge = firstHit(after, options.challengeTexts);
  if (challenge !== null) {
    return {
      status: 'blocked',
      reason: '命中验证 / 风控文案「' + challenge + '」：需人工完成，不重试、不绕过',
    };
  }

  const stillLogin = firstHit(after, options.loginMarkers);
  if (stillLogin !== null) {
    return {
      status: 'failed',
      reason: '登录后仍命中登录文案「' + stillLogin + '」：账号密码可能不对（不重试，避免锁号）',
    };
  }

  return { status: 'logged-in' };
}

/**
 * 填账号与密码。返回 null = 成功；返回字符串 = 阻塞原因。
 * 每一步都重新定位：键盘弹出 / 页面顶起都会让旧坐标失效。
 */
async function fillCredentials(device: DevicePort, account: LoginAccount): Promise<string | null> {
  const layout = await device.layout();
  if (layout === null) return '登录页拿不到布局树';
  const accountField = inputFields(layout)[0];
  if (accountField === undefined) return '登录页找不到账号输入框';

  const prefilled = accountField.text ?? '';
  if (prefilled !== '') {
    if (!(await clearField(device, prefilled.length))) {
      return (
        '账号框预填了 ' +
        prefilled.length +
        ' 字但清不掉（点击没拿到焦点，或退格无效）：请人工清空后重跑（docs/05 §3.9）'
      );
    }
    logger.info('登录：已清空预填账号（' + prefilled.length + ' 字）');
  }

  const accountPoint = await fieldPoint(device, 0);
  if (accountPoint === null) return '登录页找不到账号输入框';
  await device.input(accountPoint, account.pin);
  await sleep(INPUT_SETTLE_MS);

  const passwordPoint = await fieldPoint(device, 1);
  if (passwordPoint === null) return '登录页找不到密码输入框';
  await device.input(passwordPoint, account.password);
  await sleep(INPUT_SETTLE_MS);

  const filled = await device.layout();
  if (filled === null) return '填完密码后拿不到布局树';
  const after = inputFields(filled);
  if (after.length < 2) return '填完后输入框少于 2 个：页面可能跳走了';
  if ((after[0].text ?? '') !== account.pin) {
    return '账号框内容与 pin 不一致（可能没清干净或没输进去）：请人工检查后重跑';
  }
  if ((after[1].text ?? '') === '') return '密码框是空的：密码没输进去（键盘 / 焦点问题）';

  logger.info('登录：已填账号与密码（密码不打印）');
  return null;
}

/**
 * 清空输入框：按 length + 余量 次退格，再复检是否真的空了。
 *
 * 退格走 `uinput -K -d 2055`（DevicePort.key('delete')）：`uitest uiInput keyEvent 2055`
 * 在 H5 输入框上无效（2026-11-10 真机实测，docs/10 §八）。
 */
async function clearField(device: DevicePort, length: number): Promise<boolean> {
  const presses = Math.min(MAX_CLEAR_BACKSPACES, length + CLEAR_MARGIN);
  for (let attempt = 0; attempt < CLEAR_ATTEMPTS; attempt += 1) {
    const point = await fieldPoint(device, 0);
    if (point === null) return false;
    await device.tap(point);
    if (!(await waitForFocus(device, 0))) {
      logger.warn('登录：点了账号框但没拿到焦点（第 ' + (attempt + 1) + ' 次）');
      continue;
    }
    for (let index = 0; index < presses; index += 1) await device.key('delete');
    await sleep(INPUT_SETTLE_MS);
    if (await isFieldEmpty(device, 0)) return true;
  }
  return false;
}

/** 轮询等焦点：点完到键盘弹出有动画，焦点没到就发按键会被吞掉（2026-11-10 真机实测）。 */
async function waitForFocus(device: DevicePort, index: number): Promise<boolean> {
  const deadline = Date.now() + FOCUS_TIMEOUT_MS;
  for (;;) {
    const layout = await device.layout();
    if (layout !== null) {
      const field = inputFields(layout)[index];
      if (field !== undefined && field.focused === true) return true;
    }
    if (Date.now() >= deadline) return false;
    await sleep(FOCUS_POLL_MS);
  }
}

/** 复检输入框是否真的空了：读不到布局树按「没清掉」处理，不乐观假设。 */
async function isFieldEmpty(device: DevicePort, index: number): Promise<boolean> {
  const layout = await device.layout();
  if (layout === null) return false;
  const field = inputFields(layout)[index];
  return field !== undefined && (field.text ?? '') === '';
}

/** 勾协议：只勾不取消——已勾选就跳过，勾选态读不出来就按「已勾」继续（点一下会反向取消）。 */
async function checkAgreement(device: DevicePort): Promise<void> {
  const layout = await device.layout();
  if (layout === null) return;
  const checkbox = flatten(layout).find((node) => node.type === 'Checkbox');
  if (checkbox === undefined) {
    logger.warn('登录：没找到协议勾选框，按「已勾选」继续');
    return;
  }
  if (checkbox.checked === undefined) {
    logger.warn('登录：勾选框没有 checked 属性，按「已勾选」继续');
    return;
  }
  if (checkbox.checked) return;
  await device.tap(centerOf(checkbox));
  await sleep(INPUT_SETTLE_MS);
  logger.info('登录：勾选协议');
}

/** 提交按钮：先按 Button 类型找，找不到再退化为纯文案（不同版本节点类型不一样）。 */
async function findSubmitPoint(device: DevicePort, text: string): Promise<Point | null> {
  const layout = await device.layout();
  if (layout === null) return null;
  const typed = matchSelector(layout, { text, type: 'Button' });
  if (typed.length > 0) return centerOf(typed[0]);
  const plain = matchSelector(layout, { text });
  return plain.length === 0 ? null : centerOf(plain[0]);
}
