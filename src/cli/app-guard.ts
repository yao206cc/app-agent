/**
 * 出界守卫（docs/05 §3.7）：探索不许跑出被测 App。
 *
 * 为什么放在 cli：它要碰 device（查前台 / 按键 / 拉起），而 explore 包不许碰 device（docs/04 §4.1）。
 * 判定全确定性、不调模型：出界是事实，不是判断题（docs/07 准则 4）。
 *
 * 为什么必须有这一层：EXPLORE_EXIT_TEXTS 只能挡住「已知会跳出去」的入口，
 * 文案表永远列不全（开发调试页、运营位、第三方 SDK 页）；没有前台校验，
 * 模型就会在相机 / 相册里无止境地翻下去（2026-11-10 真机实测：20 步里 15 步在系统相册）。
 */
import type { DevicePort } from '../device/port.js';
import { logger } from '../logger/index.js';

/** 出界后最多按几次返回键：相机 → 相册 → 扫码页这种嵌套，3 次够回到 App。 */
const MAX_BACKS = 3;
/** 每次按键 / 拉起后等前台切换：与 runner 的点击等待同源（真机切页 1~3s）。 */
const SETTLE_MS = 1500;

export interface AppGuardOptions {
  bundleName: string;
  /** 拉起用；留空时由适配器查 mainElementName */
  ability?: string;
}

export interface AppGuardResult {
  /** 现在前台是否是被测 App；拿不到前台信息时也返回 true（不阻断，只少一层保护） */
  ok: boolean;
  /** 出界时看到的前台包名；没出界时不存在 */
  leftApp?: string;
  /** 怎么回来的 */
  recoveredBy?: 'back' | 'launch';
  /** ok=false 时的原因 */
  detail?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 确认前台是被测 App；不是就按「返回键 → 拉起」的顺序回退。
 *
 * 返回 ok=true 且 leftApp 存在 = 出过界、已经回来了（调用方记一条 left-app 异常）。
 */
export async function ensureInApp(
  device: DevicePort,
  options: AppGuardOptions,
): Promise<AppGuardResult> {
  const current = await device.foreground();
  if (current === null) return { ok: true };
  if (current.bundleId === options.bundleName) return { ok: true };
  return recoverInApp(device, options, current.bundleId);
}

/**
 * 已知出界时的回退：`key back` ×3 → `launch` 拉起。
 *
 * 与 ensureInApp 分开：受控出界每一步都已经查过前台，不必再查一次（每次 0.35s）。
 * 回退后仍读不到前台信息时返回 ok=true：读不到不等于没回来，宁可少一层保护也不误杀整轮。
 */
export async function recoverInApp(
  device: DevicePort,
  options: AppGuardOptions,
  leftApp?: string,
): Promise<AppGuardResult> {
  logger.warn('出界：前台是 ' + (leftApp ?? '未知应用') + '（不是 ' + options.bundleName + '），开始回退');
  for (let attempt = 0; attempt < MAX_BACKS; attempt += 1) {
    await device.key('back');
    await sleep(SETTLE_MS);
    const after = await device.foreground();
    if (after !== null && after.bundleId === options.bundleName) {
      return { ok: true, leftApp, recoveredBy: 'back' };
    }
  }

  // 返回键回不来（相机 / 相册吃掉 back）：直接拉起自己的 App，不冷启动，保留页面栈
  await device.launch(options.bundleName, options.ability);
  await sleep(SETTLE_MS);
  const after = await device.foreground();
  if (after !== null && after.bundleId === options.bundleName) {
    return { ok: true, leftApp, recoveredBy: 'launch' };
  }
  if (after === null) {
    return { ok: true, leftApp, detail: '回退后读不到前台信息（不阻断，只少一层保护）' };
  }
  return {
    ok: false,
    leftApp,
    detail:
      '按了 ' +
      MAX_BACKS +
      ' 次返回键并重新拉起 ' +
      options.bundleName +
      ' 后，前台仍是 ' +
      after.bundleId,
  };
}

