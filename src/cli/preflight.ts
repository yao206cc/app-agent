/**
 * 运行前置检查（docs/05 §3.6）。
 *
 * 为什么单独一个文件：它要看布局树（device）和业务文案（配置），
 * 而 device 不许懂业务（docs/04 §4.2 承重墙 4）；它也不属于任何业务包，
 * 所以放在应用层，由 cli 调用。
 *
 * 全部确定性，不调模型：前置检查的结论决定「这一轮跑不跑」，
 * 必须可复现、可解释（docs/07 准则 4）。
 */
import type { LayoutNode } from '../contracts/index.js';
import type { DevicePort } from '../device/port.js';
import { matchSelector } from '../selector/index.js';
import type { PreflightRecord } from '../store/index.js';

export interface PreflightOptions {
  /** 被测应用包名：前台不是它就判 blocked（锁屏 / 启动失败 / 切到别的应用） */
  bundleName: string;
  /** 页面错误特征（PAGE_ERROR_PATTERNS）：命中即认为页面没渲染出来 */
  errorPatterns: string[];
  /** 登录态特征（LOGIN_MARKERS）：命中即认为未登录 / 登录态失效 */
  loginMarkers: string[];
}

/** 命中第一条就够：同一类问题不重复报，报告里也好读。 */
function firstHit(layout: LayoutNode, patterns: string[]): string | null {
  for (const pattern of patterns) {
    if (matchSelector(layout, { text: pattern }).length > 0) return pattern;
  }
  return null;
}

/**
 * 只看当前页面：不做跨页面巡检，也不判断「有没有可用订单」（那需要业务查询，属阶段 6 C14）。
 * 返回 ok=false 时调用方一条定点都不执行，judge 判全部 blocked。
 */
export async function runPreflight(
  device: DevicePort,
  options: PreflightOptions,
): Promise<PreflightRecord> {
  const checkedAt = new Date().toISOString();
  const layout = await device.layout();
  if (layout === null) {
    return {
      ok: false,
      checkedAt,
      reasons: ['拿不到布局树：设备可能掉线，或 App 不在前台'],
      advice: ['确认 hdc list targets 有 Connected，重新启动应用后重跑'],
    };
  }

  const reasons: string[] = [];
  const advice: string[] = [];

  // 前台校验放在最前：锁屏时 aa start 也返回成功，后面所有检查都会看错页面（2026-11-11 真机）
  const foreground = await device.foreground();
  if (foreground === null) {
    reasons.push('读不到前台应用：设备可能掉线，或系统接口不可用');
    advice.push('确认 hdc list targets 有 Connected，解锁设备后重跑');
  } else if (foreground.bundleId !== options.bundleName) {
    reasons.push(
      '前台不是被测 App（当前是 ' + foreground.bundleId + '）：设备可能锁屏，或启动失败',
    );
    advice.push('解锁设备并确认 ' + options.bundleName + ' 已在前台后重跑');
  }

  const errorHit = firstHit(layout, options.errorPatterns);
  if (errorHit !== null) {
    reasons.push('页面命中错误文案「' + errorHit + '」：页面没渲染出来');
    advice.push('网络 / 环境问题：切回原环境后重启应用再跑（docs/10 §4.4）');
  }

  const loginHit = firstHit(layout, options.loginMarkers);
  if (loginHit !== null) {
    reasons.push('页面命中登录文案「' + loginHit + '」：登录态失效');
    advice.push('先跑 npm run demo:login -- --env <netEnv>（人工代理，docs/05 §3.9），或换有数据的账号');
  }

  return { ok: reasons.length === 0, checkedAt, reasons, advice };
}
