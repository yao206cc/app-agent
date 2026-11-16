import type { PreflightCheck } from '../types.js';

/** 拿不到布局树：设备掉线 / App 不在前台，后面所有检查都会看错页面。 */
export const layoutCheck: PreflightCheck = {
  id: 'layout',
  needs: ['layout'],
  run(facts) {
    if (facts.layout !== null) return { status: 'pass' };
    return {
      status: 'block',
      detail: '拿不到布局树：设备可能掉线，或 App 不在前台',
      advice: '确认 hdc list targets 有 Connected，重新启动应用后重跑',
    };
  },
};
