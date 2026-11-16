/**
 * 前置检查的类型（docs/05 §3.6）。
 *
 * 拆成「检查项 + 事实」两层：事实一次采集、多项复用；
 * 检查项之间没有顺序依赖，按场景组合（PREFLIGHT_PROFILES）。
 */
import type { EnvHostMarker } from '../../config/index.js';
import type { LayoutNode } from '../../contracts/index.js';

/** 场景：同一份检查项按场景组合（docs/05 §3.6）。 */
export type PreflightProfile = 'point' | 'explore' | 'goal';

/** 检查项需要的共享事实：一次采集，多项复用。 */
export interface PreflightFacts {
  layout: LayoutNode | null;
  foreground: { bundleId: string; ability?: string } | null;
  /** 应用进程最近域名（时间顺序）；null = 没观测到 / 不支持 */
  hosts: string[] | null;
}

export interface PreflightOptions {
  /** 被测应用包名：前台不是它就判 blocked（锁屏 / 启动失败 / 切到别的应用） */
  bundleName: string;
  /** 页面错误特征（PAGE_ERROR_PATTERNS）：命中即认为页面没渲染出来 */
  errorPatterns: string[];
  /** 登录态特征（LOGIN_MARKERS）：命中即认为未登录 / 登录态失效 */
  loginMarkers: string[];
  /** 期望环境（--env > 会话）；undefined = 不知道，environment 项 skip */
  expectedEnv?: string;
  /** 环境 → 域名特征；空 = 不做环境观测 */
  envHostMarkers: EnvHostMarker[];
  /** 观测环境与期望不一致时是否判 blocked（默认 false = warn） */
  envStrict: boolean;
}

export type PreflightStatus = 'pass' | 'warn' | 'block' | 'skip';

/** 环境观测证据：只记录，不参与 ok 判定（docs/07 准则 4）。 */
export interface PreflightObservation {
  env: string | null;
  host: string | null;
  hosts: string[];
}

export interface PreflightCheckResult {
  status: PreflightStatus;
  /** 命中说明（warn / block）或跳过原因（skip） */
  detail?: string;
  advice?: string;
  /** 检查过程中观测到的证据（目前只有 environment 用） */
  observed?: PreflightObservation;
}

export interface PreflightCheck {
  id: string;
  /** 需要哪些事实：composer 只采集被启用检查项需要的事实 */
  needs: readonly (keyof PreflightFacts)[];
  run(facts: PreflightFacts, options: PreflightOptions): PreflightCheckResult;
}
