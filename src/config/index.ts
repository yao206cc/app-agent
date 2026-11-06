/**
 * 配置加载与校验（docs/05 §3.4）。
 *
 * 全项目唯一允许读 process.env 的地方（AGENTS.md §3 R4）。
 * 启动时一次性校验：缺必填项立刻抛错，并说明「缺哪个 + 去哪配」。
 */
import { config as loadDotenv } from 'dotenv';

export interface AppConfig {
  device: { serial?: string };
  app: { bundleName: string; ability?: string; uri?: string };
  hdc: { path: string; timeoutMs: number };
  vision: { baseUrl?: string; model?: string; apiKey?: string };
  run: { runsDir: string };
}

/**
 * 技术默认值，与业务无关，允许写在代码里（AGENTS.md §3.2）。
 * - hdc 默认走 PATH；DevEco 装在非标准路径时用 HDC_PATH 覆盖
 * - 超时 10s：单条 hdc 命令正常耗时远小于它（真机实测 dumpLayout 约 2s）
 * - 产物目录 data/runs：相对仓库根，属运行产物，不进 git
 */
const DEFAULT_HDC_PATH = 'hdc';
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_RUNS_DIR = 'data/runs';

function readOptional(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const value = raw.trim();
  return value === '' ? undefined : value;
}

/**
 * 纯函数：只吃 env，不读全局状态，便于单测与重放。
 * 缺必填项立刻抛错，不允许跑到一半才炸（AGENTS.md §3.5）。
 */
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const bundleName = readOptional(env, 'APP_BUNDLE_NAME');
  if (bundleName === undefined) {
    throw new Error(
      '缺少必填配置 APP_BUNDLE_NAME：请在 .env 里填被测应用包名（参考 .env.example）',
    );
  }

  const visionBaseUrl = readOptional(env, 'VISION_MODEL_BASE_URL');
  const visionModel = readOptional(env, 'VISION_MODEL_NAME');
  const visionApiKey = readOptional(env, 'VISION_MODEL_API_KEY');
  const visionCount = [visionBaseUrl, visionModel, visionApiKey].filter(
    (value) => value !== undefined,
  ).length;
  if (visionCount !== 0 && visionCount !== 3) {
    throw new Error(
      '视觉模型配置不完整：VISION_MODEL_BASE_URL / VISION_MODEL_NAME / VISION_MODEL_API_KEY 必须同时配置或同时留空（参考 .env.example）',
    );
  }

  return {
    device: { serial: readOptional(env, 'DEVICE_SERIAL') },
    app: {
      bundleName,
      ability: readOptional(env, 'APP_ABILITY'),
      uri: readOptional(env, 'APP_URI'),
    },
    hdc: {
      path: readOptional(env, 'HDC_PATH') ?? DEFAULT_HDC_PATH,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    },
    vision:
      visionCount === 3
        ? { baseUrl: visionBaseUrl, model: visionModel, apiKey: visionApiKey }
        : {},
    run: { runsDir: DEFAULT_RUNS_DIR },
  };
}

/** 读 .env 后加载配置。cli 只调这一个入口。 */
export function loadConfigFromEnv(): AppConfig {
  loadDotenv();
  return loadConfig(process.env);
}
