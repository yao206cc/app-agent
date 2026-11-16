/**
 * 环境切换（docs/05 §3.8）。
 *
 * 为什么单独一个文件：它要拼协议链接（业务参数来自配置）并驱动设备，
 * 而 device 不许懂业务（docs/04 §4.2 承重墙 4）；它也不属于任何业务包，所以放在应用层。
 *
 * 语义（2026-11-10 你提供）：App 收到 netEnv 后**必须重启**才生效。
 * 这里只负责「投递参数 + 等 App 收到」；重启由随后的冷启动完成——所以 --env 与 --warm 互斥，
 * 由 readEnvironmentRequest 拦住：不重启就等于没换环境。
 */
import type { AppConfig } from '../config/index.js';
import type { DevicePort } from '../device/port.js';
import { logger } from '../logger/index.js';
import type { EnvironmentRecord } from '../store/index.js';
import { hasFlag, readFlag } from './args.js';

/** 合法环境值：大小写不敏感，统一转小写后比较（docs/05 §3.8）。 */
const NET_ENVS = ['production', 'uat', 'test'] as const;
type NetEnv = (typeof NET_ENVS)[number];

/** 投递深链后等 App 处理完：与导航等待同源（实测切页 2~3s 才出内容）。 */
const ENV_SETTLE_MS = 3000;

export interface EnvironmentRequest {
  netEnv: NetEnv;
  swimlane?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 从命令行读 --env / --swimlane 并一次性校验完（在连设备之前失败，不浪费一轮真机）。
 *
 * 没写 --env 时返回 undefined：行为与之前完全一致（不带 --env 就不碰环境）。
 */
export function readEnvironmentRequest(
  argv: string[],
  config: AppConfig['environment'],
): EnvironmentRequest | undefined {
  const netEnvRaw = readFlag(argv, 'env');
  const swimlane = readFlag(argv, 'swimlane');
  if (netEnvRaw === undefined) {
    if (swimlane !== undefined) {
      throw new Error('--swimlane 必须与 --env test 一起用：不带 --env 时不会切换环境（docs/05 §3.8）');
    }
    return undefined;
  }
  if (hasFlag(argv, 'warm')) {
    throw new Error(
      '--env 与 --warm 不能同用：换环境必须重启应用，--warm 的「不重启」前提不成立（docs/05 §3.8）',
    );
  }
  if (config.deeplink === undefined || config.baseParams === undefined) {
    throw new Error(
      '--env 需要 APP_ENV_DEEPLINK 与 APP_ENV_BASE_PARAMS：请在 .env 里填深链模板（含 {params}）与业务参数 JSON（参考 .env.example，docs/05 §3.8）',
    );
  }

  const netEnv = netEnvRaw.trim().toLowerCase();
  const hit = NET_ENVS.find((item) => item === netEnv);
  if (hit === undefined) {
    throw new Error('--env 只能是 ' + NET_ENVS.join(' / ') + '（大小写不敏感），实际是 ' + netEnvRaw);
  }
  if (swimlane !== undefined && hit !== 'test') {
    throw new Error('--swimlane 只在 --env test 时有效：' + hit + ' 环境没有泳道（docs/05 §3.8）');
  }
  return swimlane === undefined ? { netEnv: hit } : { netEnv: hit, swimlane };
}

/**
 * 拼深链：业务参数来自配置，netEnv / swimlane 由这里追加。
 *
 * 旧泳道一律先删掉：链接语义要可复现——同一个 --env test 不带 --swimlane，
 * 不能因为配置里残留 swimlane 就跑到别的泳道上去（docs/05 §3.8）。
 */
export function buildEnvironmentLink(
  config: AppConfig['environment'],
  request: EnvironmentRequest,
): string {
  if (config.deeplink === undefined || config.baseParams === undefined) {
    throw new Error('缺少 APP_ENV_DEEPLINK / APP_ENV_BASE_PARAMS：换环境链接拼不出来（参考 .env.example）');
  }
  const params: Record<string, unknown> = { ...config.baseParams, netEnv: request.netEnv };
  delete params.swimlane;
  if (request.swimlane !== undefined) params.swimlane = request.swimlane;
  return config.deeplink.split('{params}').join(JSON.stringify(params));
}

/**
 * 把环境参数投递给 App。
 *
 * 返回时 App 已收到参数（可能跳到 baseParams 指定的页面），但**还没重启**：
 * 调用方必须紧接着冷启动（openApp 默认 coldStart=true），否则环境不生效。
 */
export async function switchEnvironment(
  device: DevicePort,
  app: AppConfig['app'],
  config: AppConfig['environment'],
  request: EnvironmentRequest,
): Promise<EnvironmentRecord> {
  const link = buildEnvironmentLink(config, request);
  await device.launch(app.bundleName, app.ability, link);
  await sleep(ENV_SETTLE_MS);
  logger.info('已投递环境参数：' + link);
  const record: EnvironmentRecord = { netEnv: request.netEnv, switchedAt: new Date().toISOString() };
  if (request.swimlane !== undefined) record.swimlane = request.swimlane;
  return record;
}

/**
 * 护栏文案的「本次运行生效版」（docs/05 §3.7）。
 *
 * 为什么放在这里：只有这一层知道「本次跑在哪个环境」（--env 或登录会话），
 * 而 explore 包不许读配置 / 环境（R4 / R8）。放行只做「减条目」：
 * - uat / test：从 blockTexts 里精确减掉 relaxedTexts 里的条目（如「去结算」）；
 * - production / 环境未知：原样返回，一条都不放行（安全默认：宁可挡住，不可误点）；
 * - exitTexts（相机 / 浏览器 / 开发调试）永不参与放行。
 */
export interface BlockTextsPlan {
  /** 本次运行实际生效的禁止文案 */
  blockTexts: string[];
  /** 实际放行的条目（只有 uat / test 才可能非空） */
  relaxed: string[];
  /** 配置了但不在 blockTexts 里的条目（写错 / 已删）：不生效，只提示 */
  unknown: string[];
}

export function planBlockTexts(
  explore: AppConfig['explore'],
  netEnv: string | undefined,
): BlockTextsPlan {
  // 会话文件里的 netEnv 是自由文本（可能带大小写），统一归一化后再判
  const env = netEnv?.trim().toLowerCase();
  if (env !== 'uat' && env !== 'test') {
    return { blockTexts: explore.blockTexts, relaxed: [], unknown: [] };
  }
  const wanted = new Set(explore.relaxedTexts);
  const relaxed: string[] = [];
  const blockTexts = explore.blockTexts.filter((text) => {
    if (!wanted.has(text)) return true;
    relaxed.push(text);
    return false;
  });
  const unknown = explore.relaxedTexts.filter((text) => !explore.blockTexts.includes(text));
  return { blockTexts, relaxed, unknown };
}
