import type { PreflightCheck } from '../types.js';
import { firstHit } from './shared.js';

export const loginCheck: PreflightCheck = {
  id: 'login',
  needs: ['layout'],
  run(facts, options) {
    if (facts.layout === null) return { status: 'skip', detail: '没有布局树，跳过' };
    const hit = firstHit(facts.layout, options.loginMarkers);
    if (hit === null) return { status: 'pass' };
    return {
      status: 'block',
      detail: '页面命中登录文案「' + hit + '」：登录态失效',
      advice: '先跑 npm run demo:login -- --env <netEnv>（人工代理，docs/05 §3.9），或换有数据的账号',
    };
  },
};
