import type { PreflightCheck } from '../types.js';
import { firstHit } from './shared.js';

export const pageErrorCheck: PreflightCheck = {
  id: 'page-error',
  needs: ['layout'],
  run(facts, options) {
    if (facts.layout === null) return { status: 'skip', detail: '没有布局树，跳过' };
    const hit = firstHit(facts.layout, options.errorPatterns);
    if (hit === null) return { status: 'pass' };
    return {
      status: 'block',
      detail: '页面命中错误文案「' + hit + '」：页面没渲染出来',
      advice: '网络 / 环境问题：切回原环境后重启应用再跑（docs/10 §4.4）',
    };
  },
};
