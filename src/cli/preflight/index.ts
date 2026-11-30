/**
 * 运行前置检查（docs/05 §3.6）。
 *
 * 为什么在应用层：它要看布局树（device）和业务文案（配置），
 * 而 device 不许懂业务（docs/04 §4.2 承重墙 4）；它也不属于任何业务包。
 *
 * 结构：检查项注册表 + 场景组合。事实一次采集、多项复用；
 * 检查项之间没有顺序依赖，新增场景只改 PREFLIGHT_PROFILES。
 */
import type { DevicePort } from '../../device/port.js';
import type { PreflightCheckRecord, PreflightRecord } from '../../store/index.js';
import { environmentCheck } from './checks/environment.js';
import { foregroundCheck } from './checks/foreground.js';
import { layoutCheck } from './checks/layout.js';
import { loginCheck } from './checks/login.js';
import { pageErrorCheck } from './checks/page-error.js';
import type { PreflightCheck, PreflightFacts, PreflightOptions } from './types.js';

export type { PreflightOptions } from './types.js';

/** 检查项清单：顺序 = 执行顺序。 */
export const PREFLIGHT_CHECKS: readonly PreflightCheck[] = [
  layoutCheck,
  foregroundCheck,
  pageErrorCheck,
  loginCheck,
  environmentCheck,
];

/**
 * 场景 → 检查项 id（docs/05 §3.6）。
 * 今天三个场景用同一组；这张表是唯一扩展点：新增场景只改这里，不改检查项。
 */
export const PREFLIGHT_PROFILES = {
  point: ['layout', 'foreground', 'page-error', 'login', 'environment'],
  explore: ['layout', 'foreground', 'page-error', 'login', 'environment'],
  goal: ['layout', 'foreground', 'page-error', 'login', 'environment'],
} as const satisfies Record<string, readonly string[]>;

/** 场景名从组合表派生：新增场景只维护表，不重复维护类型与入口名单。 */
export type PreflightProfile = keyof typeof PREFLIGHT_PROFILES;

/**
 * 返回 ok=false 时调用方一条定点都不执行，judge 判全部 blocked。
 * 返回 ok=true 但 warnings 非空时：照常执行，告警单独展示（证据，不是判据）。
 */
export async function runPreflight(
  device: DevicePort,
  options: PreflightOptions,
  profile: PreflightProfile = 'point',
): Promise<PreflightRecord> {
  const checkedAt = new Date().toISOString();
  if (!Object.hasOwn(PREFLIGHT_PROFILES, profile)) {
    throw new Error('未知前置检查场景「' + profile + '」：请使用 ' + Object.keys(PREFLIGHT_PROFILES).join(' / '));
  }
  const enabledIds: readonly string[] = PREFLIGHT_PROFILES[profile];
  const registeredIds = new Set(PREFLIGHT_CHECKS.map((check) => check.id));
  const missing = enabledIds.filter((id) => !registeredIds.has(id));
  if (missing.length > 0) {
    throw new Error('前置检查场景「' + profile + '」引用未注册检查项：' + missing.join(' / '));
  }
  const enabled = PREFLIGHT_CHECKS.filter((check) => enabledIds.includes(check.id));
  const needs = new Set(enabled.flatMap((check) => check.needs));

  // 事实一次采集：布局树 / 前台 / 域名各最多一次（探索每步都要查前台，这里不能重复）
  const facts: PreflightFacts = {
    layout: needs.has('layout') ? await device.layout() : null,
    foreground: needs.has('foreground') ? await device.foreground() : null,
    hosts: needs.has('hosts') ? await device.recentHosts(options.bundleName) : null,
  };

  const checks: PreflightCheckRecord[] = [];
  const reasons: string[] = [];
  const advice: string[] = [];
  const warnings: string[] = [];
  let observed: PreflightRecord['observed'];

  for (const check of enabled) {
    const result = check.run(facts, options);
    checks.push({
      id: check.id,
      status: result.status,
      ...(result.detail === undefined ? {} : { detail: result.detail }),
    });
    if (result.observed !== undefined) observed = result.observed;
    if (result.status === 'block') {
      reasons.push(result.detail ?? check.id + ' 未通过');
      if (result.advice !== undefined) advice.push(result.advice);
    }
    if (result.status === 'warn') {
      warnings.push(result.detail ?? check.id + ' 告警');
      if (result.advice !== undefined) advice.push(result.advice);
    }
  }

  return {
    ok: reasons.length === 0,
    checkedAt,
    profile,
    checks,
    reasons,
    advice,
    warnings,
    ...(observed === undefined ? {} : { observed }),
  };
}
