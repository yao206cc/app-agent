import type { PreflightCheck } from '../types.js';

/**
 * 前台校验放在最前：锁屏时 aa start 也返回成功，后面所有检查都会看错页面（2026-11-11 真机）。
 */
export const foregroundCheck: PreflightCheck = {
  id: 'foreground',
  needs: ['foreground'],
  run(facts, options) {
    const foreground = facts.foreground;
    if (foreground === null) {
      return {
        status: 'block',
        detail: '读不到前台应用：设备可能掉线，或系统接口不可用',
        advice: '确认 hdc list targets 有 Connected，解锁设备后重跑',
      };
    }
    if (foreground.bundleId === options.bundleName) return { status: 'pass' };
    return {
      status: 'block',
      detail: '前台不是被测 App（当前是 ' + foreground.bundleId + '）：设备可能锁屏，或启动失败',
      advice: '解锁设备并确认 ' + options.bundleName + ' 已在前台后重跑',
    };
  },
};
