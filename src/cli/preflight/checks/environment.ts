/**
 * 环境观测（docs/05 §3.6）。
 *
 * 信号来自应用进程最近日志里的域名：只能说明「最近一次能识别环境的域名是什么」，
 * 不能说明「此刻一定在哪个环境」（缓冲区是历史，配置报文里会带别的环境 URL）。
 * 所以默认只 warn；要拦得显式开 PREFLIGHT_ENV_STRICT（docs/07 准则 4）。
 */
import type { EnvHostMarker } from '../../../config/index.js';
import type { PreflightCheck, PreflightObservation } from '../types.js';

export const environmentCheck: PreflightCheck = {
  id: 'environment',
  needs: ['hosts'],
  run(facts, options) {
    const expected = options.expectedEnv;
    if (expected === undefined) {
      return { status: 'skip', detail: '不知道期望环境（没写 --env，也没有登录会话）' };
    }
    if (options.envHostMarkers.length === 0) {
      return { status: 'skip', detail: '没配 ENV_HOST_MARKERS，不做环境观测' };
    }
    const hosts = facts.hosts;
    if (hosts === null || hosts.length === 0) {
      return { status: 'skip', detail: '没观测到域名（hilog 取不到 / 缓冲区为空）' };
    }
    const observed = observeEnv(hosts, options.envHostMarkers);
    const evidence: PreflightObservation = {
      env: observed === null ? null : observed.env,
      host: observed === null ? null : observed.host,
      hosts: [...new Set(hosts)].slice(-10),
    };
    if (observed === null) {
      return { status: 'skip', detail: '最近域名里没有能识别环境的特征', observed: evidence };
    }
    if (observed.env === expected) return { status: 'pass', observed: evidence };
    return {
      status: options.envStrict ? 'block' : 'warn',
      detail: '观测到 ' + observed.env + ' 环境域名「' + observed.host + '」，期望 ' + expected,
      advice: '确认端上环境（浮动 ICON）与 --env / 会话一致后重启应用；或核对 ENV_HOST_MARKERS',
      observed: evidence,
    };
  },
};

interface ObservedEnv {
  env: string;
  host: string;
}

/**
 * 从最近往前找第一个能识别环境的域名。
 * 最长后缀匹配优先；两个环境等长命中 = 有歧义，返回 null（不猜）。
 */
function observeEnv(hosts: string[], markers: EnvHostMarker[]): ObservedEnv | null {
  for (let index = hosts.length - 1; index >= 0; index -= 1) {
    const host = hosts[index];
    let best: { env: string; length: number } | null = null;
    let ambiguous = false;
    for (const marker of markers) {
      for (const suffix of marker.hosts) {
        if (!host.endsWith(suffix)) continue;
        if (best === null || suffix.length > best.length) {
          best = { env: marker.env, length: suffix.length };
          ambiguous = false;
        } else if (suffix.length === best.length && marker.env !== best.env) {
          ambiguous = true;
        }
      }
    }
    if (best === null) continue;
    if (ambiguous) return null;
    return { env: best.env, host };
  }
  return null;
}
