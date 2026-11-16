/**
 * 配置加载与校验（docs/05 §3.4）。
 *
 * 全项目唯一允许读 process.env 的地方（AGENTS.md §3 R4）。
 * 启动时一次性校验：缺必填项立刻抛错，并说明「缺哪个 + 去哪配」。
 */
import { config as loadDotenv } from 'dotenv';

/** 一组 OpenAI 兼容模型配置：三个键必须同时存在或同时留空。 */
export interface ModelConfig {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

/** 控制台日志级别（docs/05 §3.10）。与 logger 包同构，但不 import 它（config 只依赖 contracts）。 */
export type LogLevelName = 'debug' | 'info' | 'warn' | 'error';

/** 模型对话打印详细程度（docs/05 §3.10）。 */
export type LlmTraceLevel = 'off' | 'summary' | 'full';

/**
 * 登录（人工代理，docs/05 §3.9）。
 *
 * 入口文案 / 提交按钮 / 验证码文案都是 App 业务文案，必须外置（AGENTS §3.1）；
 * 账号按环境区分，格式 `pin:password`，解析在 cli/login（这里只原样透传）。
 */
export interface LoginConfig {
  /** 登录入口文案，顺序 = 点击顺序（从冷启动首页开始）；空 = 不支持 demo:login */
  entryTexts: string[];
  /** 提交按钮文案；空 = 不支持 demo:login */
  submitText?: string;
  /** 验证码 / 风控文案：登录后命中即判 blocked；空 = 无法区分验证码与密码错误 */
  challengeTexts: string[];
  /** 按环境区分的测试账号原始值 `pin:password` */
  accounts: { production?: string; uat?: string; test?: string };
}

/**
 * 环境 → 域名特征（docs/05 §3.6）。
 * 只用于前置检查的「环境观测」：命中别的环境只 warn，不参与 blocked 判定。
 */
export interface EnvHostMarker {
  env: string;
  hosts: string[];
}

export interface AppConfig {
  device: { serial?: string };
  /**
   * webDeeplink = H5 页面的深链模板（含 {url} 占位，docs/05 §3.5）。
   * 属应用私有协议，必须外置；空 = 不支持 how.kind=web 的数据态。
   */
  app: { bundleName: string; ability?: string; uri?: string; webDeeplink?: string };
  /**
   * environment = 换环境协议（docs/05 §3.8）：deeplink 含 {params} 占位，
   * baseParams 是业务参数对象，netEnv / swimlane 由 cli 追加。空 = 不支持 --env。
   */
  environment: { deeplink?: string; baseParams?: Record<string, unknown> };
  hdc: { path: string; timeoutMs: number };
  vision: ModelConfig;
  /** PRD → 定点用的模型（docs/04 §七：target 允许调 LLM） */
  reasoning: ModelConfig;
  /** 读 JoySpace 的外部命令前缀，鉴权由它负责（docs/09 Q10） */
  joyspace: { cmd: string };
  /** 判定用：页面上出现这些文案就认为「页面没渲染出来」，判 blocked 而不是 fail */
  judge: { errorPatterns: string[] };
  /**
   * 运行前置检查（docs/05 §3.6）。
   * loginMarkers 是业务文案；envHostMarkers 是环境域名特征（证据用）；
   * envStrict=false 时环境不一致只 warn（hilog 缓冲区是历史，不能当判据）。
   */
  preflight: { loginMarkers: string[]; envHostMarkers: EnvHostMarker[]; envStrict: boolean };
  /** 取证前关浮层用的关闭文案（docs/05 §3.3.2）；空 = 只靠右上角按钮与点外部兜底 */
  overlay: { dismissTexts: string[] };
  /** runsDir = 证据目录；statesDir = 数据态知识库目录（§3.5）；memoryDir = 探索记忆（§3.11） */
  run: { runsDir: string; statesDir: string; memoryDir: string };
  /** 运行日志（docs/05 §3.10）：控制台级别 + 模型对话详细程度 */
  log: { level: LogLevelName; llmTrace: LlmTraceLevel };
  /** 登录与会话（docs/05 §3.9）：入口文案 / 提交文案 / 验证码文案 / 按环境账号 */
  login: LoginConfig;
  /** sessionDir = 登录会话目录（docs/05 §3.9）；只记 pin，不记密码 */
  session: { dir: string };
  /**
   * 探索预算与护栏（docs/05 §3.7）。
   * blockTexts 是业务文案（支付 / 下单 / 删除…），必须外置；空 = demo:explore 拒绝运行。
   */
  explore: {
    maxSteps: number;
    maxModelCalls: number;
    modelTimeoutMs: number;
    blockTexts: string[];
    /** EXPLORE_RELAXED_TEXTS：只在 uat / test 从 blockTexts 里放行的条目（精确匹配，docs/05 §3.7） */
    relaxedTexts: string[];
    /** EXPLORE_EXIT_TEXTS：进去就收不回来的入口（相机 / 拍照 / 浏览器…），命中即丢弃 */
    exitTexts: string[];
    /** EXPLORE_MAX_OFF_APP_STEPS：单次受控出界最多几步（docs/05 §3.7） */
    maxOffAppSteps: number;
    /** EXPLORE_MAX_OFF_APP_TOTAL：整轮受控出界累计步数上限 */
    maxOffAppTotal: number;
    /** EXPLORE_OFF_APP_MAX_PICKS：单次出界最多点几张图（无文案图片类元素） */
    offAppMaxPicks: number;
    /** EXPLORE_OFF_APP_ALLOW_TEXTS：出界期间唯一允许的文案；空 = 出界即回退（安全降级） */
    offAppAllowTexts: string[];
    /** EXPLORE_OFF_APP_DENY_TEXTS：出界期间优先拒绝的文案（属性 / 详细信息 / 编辑…） */
    offAppDenyTexts: string[];
  };
  /**
   * 目标驱动探索预算（docs/05 §3.12，阶段 7）。
   * vision 是开关不是密钥：视觉模型配置在 VISION_MODEL_*，这里只决定允不允许用。
   */
  goal: {
    maxSteps: number;
    maxModelCalls: number;
    vision: boolean;
    /** 出界 / 错误页自恢复次数：用完才判 blocked（docs/05 §3.12） */
    maxRecoveries: number;
  };
}

/**
 * 技术默认值，与业务无关，允许写在代码里（AGENTS.md §3.2）。
 * - hdc 默认走 PATH；DevEco 装在非标准路径时用 HDC_PATH 覆盖
 * - 超时 10s：单条 hdc 命令正常耗时远小于它（真机实测 dumpLayout 约 2s）
 * - 产物目录 data/runs：相对仓库根，属运行产物，不进 git
 * - JoySpace 默认走 o2 的 webcli：换工具只改 JOYSPACE_CMD，不改代码
 */
const DEFAULT_HDC_PATH = 'hdc';
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_RUNS_DIR = 'data/runs';
/** 数据态知识库：运行期积累的知识，按包名分文件；属技术默认值，可用 STATE_STORE_DIR 覆盖 */
const DEFAULT_STATES_DIR = 'data/states';
/** 探索记忆目录（docs/05 §3.11）：页面 / 死路 / 成功路径；属运行期经验，不进 git */
const DEFAULT_MEMORY_DIR = 'data/memory';
/** 登录会话目录：运行产物，按包名分文件，不进 git；属技术默认值（与 runsDir 同源） */
const DEFAULT_SESSION_DIR = 'data/session';
/**
 * 探索预算默认值（docs/05 §3.7）：
 * - 20 步是 docs/08 阶段 6 的验收口径（「连续探索 20 步不卡死」）
 * - 模型调用与步数分开计：--replay 时步数照走、调用为 0
 * - 单次 60s 覆盖 deepseek-flash 正常耗时；超时按决策失败处理，不静默降级
 */
const DEFAULT_EXPLORE_MAX_STEPS = 20;
/** 日志默认值（docs/05 §3.10）：info + summary，够看又不刷屏 */
const DEFAULT_LOG_LEVEL: LogLevelName = 'info';
const DEFAULT_LLM_TRACE: LlmTraceLevel = 'summary';
const DEFAULT_EXPLORE_MAX_MODEL_CALLS = 20;
const DEFAULT_EXPLORE_MODEL_TIMEOUT_MS = 60000;
/**
 * 受控出界预算（docs/05 §3.7）：
 * - 单次 4 步够走完「相册 → 选图 → 确定 → 返回」，再多就是漫游
 * - 整轮 12 步 = 最多 3 次完整子流程，防止模型反复进出系统应用
 * - 点图 1 张：点图会改相册选中态，一次子流程只需要一张
 */
const DEFAULT_EXPLORE_MAX_OFF_APP_STEPS = 4;
const DEFAULT_EXPLORE_MAX_OFF_APP_TOTAL = 12;
const DEFAULT_EXPLORE_OFF_APP_MAX_PICKS = 1;
/**
 * 目标驱动预算（docs/05 §3.12）：
 * - 30 步覆盖「首页 → 目标页 → 验证」的常见路径（比好奇心 20 步宽，因为目标更远）
 * - 模型调用与步数分开计：记忆重放时步数照走、调用为 0
 * - 视觉默认关：每步一张图成本翻倍，只在 --vision / GOAL_VISION=true 时开
 */
const DEFAULT_GOAL_MAX_STEPS = 30;
const DEFAULT_GOAL_MAX_MODEL_CALLS = 30;
const DEFAULT_GOAL_VISION = false;
const DEFAULT_GOAL_MAX_RECOVERIES = 3;
const DEFAULT_JOYSPACE_CMD = 'o2 launch webcli:joyspace';

function readOptional(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const value = raw.trim();
  return value === '' ? undefined : value;
}

/** 三个键必须同时配置或同时留空：半套配置比没配更坑。 */
function readModel(env: NodeJS.ProcessEnv, prefix: string): ModelConfig {
  const baseUrl = readOptional(env, prefix + '_BASE_URL');
  const model = readOptional(env, prefix + '_NAME');
  const apiKey = readOptional(env, prefix + '_API_KEY');
  const count = [baseUrl, model, apiKey].filter((value) => value !== undefined).length;
  if (count !== 0 && count !== 3) {
    throw new Error(
      prefix +
        '_BASE_URL / ' +
        prefix +
        '_NAME / ' +
        prefix +
        '_API_KEY 必须同时配置或同时留空（参考 .env.example）',
    );
  }
  return count === 3 ? { baseUrl, model, apiKey } : {};
}

/** 逗号分隔的列表；空项丢掉，全空返回空数组。 */
function readList(env: NodeJS.ProcessEnv, key: string): string[] {
  const raw = readOptional(env, key);
  if (raw === undefined) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/** 读正整数配置项：写错立刻报错，不静默退回默认值（AGENTS §3.5）。 */
function readInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = readOptional(env, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(key + ' 必须是正整数，当前是「' + raw + '」（参考 .env.example）');
  }
  return value;
}

/** 读布尔配置：只认 true / false，写错立刻报错（不静默当 false）。 */
function readBool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = readOptional(env, key);
  if (raw === undefined) return fallback;
  const value = raw.trim().toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(key + ' 只能是 true / false，当前是「' + raw + '」（参考 .env.example）');
}

/** 读枚举配置：写错立刻报错并列出合法值，不静默退回默认值（AGENTS §3.5）。 */
function readEnum<T extends string>(
  env: NodeJS.ProcessEnv,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const raw = readOptional(env, key);
  if (raw === undefined) return fallback;
  const value = raw.trim().toLowerCase();
  if (!allowed.includes(value as T)) {
    throw new Error(
      key + ' 只能是 ' + allowed.join(' / ') + '，当前是「' + raw + '」（参考 .env.example）',
    );
  }
  return value as T;
}

/**
 * 读一个 JSON 对象配置项（如 APP_ENV_BASE_PARAMS）。
 * 启动时就解析：写错了立刻报错，不要等到真机跑到一半才发现参数拼不出来（AGENTS §3.5）。
 */
function readJsonObject(env: NodeJS.ProcessEnv, key: string): Record<string, unknown> | undefined {
  const raw = readOptional(env, key);
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(key + ' 不是合法 JSON：' + reason + '（参考 .env.example）');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(key + ' 必须是 JSON 对象，例如 {"des":"productdetail","skuId":"123"}（参考 .env.example）');
  }
  return parsed as Record<string, unknown>;
}

/**
 * 读环境 → 域名特征（ENV_HOST_MARKERS，docs/05 §3.6）。
 * 格式 `env:host1|host2,env2:host3`；写错立刻报错，不静默跳过（AGENTS §3.5）。
 */
function readEnvHostMarkers(env: NodeJS.ProcessEnv): EnvHostMarker[] {
  const raw = readOptional(env, 'ENV_HOST_MARKERS');
  if (raw === undefined) return [];
  const out: EnvHostMarker[] = [];
  for (const item of raw.split(',')) {
    const entry = item.trim();
    if (entry === '') continue;
    const at = entry.indexOf(':');
    if (at <= 0 || at === entry.length - 1) {
      throw new Error(
        'ENV_HOST_MARKERS 每项格式是 env:host1|host2，当前是「' + entry + '」（参考 .env.example）',
      );
    }
    const envName = entry.slice(0, at).trim();
    const hosts = entry
      .slice(at + 1)
      .split('|')
      .map((host) => host.trim())
      .filter((host) => host !== '');
    if (envName === '' || hosts.length === 0) {
      throw new Error(
        'ENV_HOST_MARKERS 每项格式是 env:host1|host2，当前是「' + entry + '」（参考 .env.example）',
      );
    }
    out.push({ env: envName, hosts });
  }
  return out;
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
  const webDeeplink = readOptional(env, 'APP_WEB_DEEPLINK');
  if (webDeeplink !== undefined && !webDeeplink.includes('{url}')) {
    throw new Error(
      'APP_WEB_DEEPLINK 缺少 {url} 占位：模板要写成 openapp.yhdmobile://virtual?params={"category":"jump","des":"web","url":"{url}"}（参考 .env.example）',
    );
  }

  const envDeeplink = readOptional(env, 'APP_ENV_DEEPLINK');
  if (envDeeplink !== undefined && !envDeeplink.includes('{params}')) {
    throw new Error(
      'APP_ENV_DEEPLINK 缺少 {params} 占位：模板要写成 openapp.yhdmobile://virtual?params={params}（参考 .env.example）',
    );
  }

  return {
    device: { serial: readOptional(env, 'DEVICE_SERIAL') },
    app: {
      bundleName,
      ability: readOptional(env, 'APP_ABILITY'),
      uri: readOptional(env, 'APP_URI'),
      webDeeplink,
    },
    environment: {
      deeplink: envDeeplink,
      baseParams: readJsonObject(env, 'APP_ENV_BASE_PARAMS'),
    },
    hdc: {
      path: readOptional(env, 'HDC_PATH') ?? DEFAULT_HDC_PATH,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    },
    vision: readModel(env, 'VISION_MODEL'),
    reasoning: readModel(env, 'REASONING_MODEL'),
    joyspace: { cmd: readOptional(env, 'JOYSPACE_CMD') ?? DEFAULT_JOYSPACE_CMD },
    judge: { errorPatterns: readList(env, 'PAGE_ERROR_PATTERNS') },
    preflight: {
      loginMarkers: readList(env, 'LOGIN_MARKERS'),
      envHostMarkers: readEnvHostMarkers(env),
      envStrict: readBool(env, 'PREFLIGHT_ENV_STRICT', false),
    },
    overlay: { dismissTexts: readList(env, 'DISMISS_TEXTS') },
    run: {
      runsDir: DEFAULT_RUNS_DIR,
      statesDir: readOptional(env, 'STATE_STORE_DIR') ?? DEFAULT_STATES_DIR,
      memoryDir: readOptional(env, 'MEMORY_DIR') ?? DEFAULT_MEMORY_DIR,
    },
    log: {
      level: readEnum(env, 'LOG_LEVEL', ['debug', 'info', 'warn', 'error'] as const, DEFAULT_LOG_LEVEL),
      llmTrace: readEnum(env, 'LLM_TRACE', ['off', 'summary', 'full'] as const, DEFAULT_LLM_TRACE),
    },
    login: {
      entryTexts: readList(env, 'LOGIN_ENTRY_TEXTS'),
      submitText: readOptional(env, 'LOGIN_SUBMIT_TEXT'),
      challengeTexts: readList(env, 'LOGIN_CHALLENGE_TEXTS'),
      accounts: {
        production: readOptional(env, 'TEST_ACCOUNT_PRODUCTION'),
        uat: readOptional(env, 'TEST_ACCOUNT_UAT'),
        test: readOptional(env, 'TEST_ACCOUNT_TEST'),
      },
    },
    session: { dir: readOptional(env, 'SESSION_DIR') ?? DEFAULT_SESSION_DIR },
    explore: {
      maxSteps: readInt(env, 'EXPLORE_MAX_STEPS', DEFAULT_EXPLORE_MAX_STEPS),
      maxModelCalls: readInt(env, 'EXPLORE_MAX_MODEL_CALLS', DEFAULT_EXPLORE_MAX_MODEL_CALLS),
      modelTimeoutMs: readInt(env, 'EXPLORE_MODEL_TIMEOUT_MS', DEFAULT_EXPLORE_MODEL_TIMEOUT_MS),
      blockTexts: readList(env, 'EXPLORE_BLOCK_TEXTS'),
      relaxedTexts: readList(env, 'EXPLORE_RELAXED_TEXTS'),
      exitTexts: readList(env, 'EXPLORE_EXIT_TEXTS'),
      maxOffAppSteps: readInt(env, 'EXPLORE_MAX_OFF_APP_STEPS', DEFAULT_EXPLORE_MAX_OFF_APP_STEPS),
      maxOffAppTotal: readInt(env, 'EXPLORE_MAX_OFF_APP_TOTAL', DEFAULT_EXPLORE_MAX_OFF_APP_TOTAL),
      offAppMaxPicks: readInt(env, 'EXPLORE_OFF_APP_MAX_PICKS', DEFAULT_EXPLORE_OFF_APP_MAX_PICKS),
      offAppAllowTexts: readList(env, 'EXPLORE_OFF_APP_ALLOW_TEXTS'),
      offAppDenyTexts: readList(env, 'EXPLORE_OFF_APP_DENY_TEXTS'),
    },
    goal: {
      maxSteps: readInt(env, 'GOAL_MAX_STEPS', DEFAULT_GOAL_MAX_STEPS),
      maxModelCalls: readInt(env, 'GOAL_MAX_MODEL_CALLS', DEFAULT_GOAL_MAX_MODEL_CALLS),
      vision: readBool(env, 'GOAL_VISION', DEFAULT_GOAL_VISION),
      maxRecoveries: readInt(env, 'GOAL_MAX_RECOVERIES', DEFAULT_GOAL_MAX_RECOVERIES),
    },
  };
}

/** 读 .env 后加载配置。cli 只调这一个入口。 */
export function loadConfigFromEnv(): AppConfig {
  loadDotenv();
  return loadConfig(process.env);
}

