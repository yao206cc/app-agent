import { logger } from './logger.js';
import { AppiumDriver } from './driver/appium.js';
import { WebViewController } from './driver/webview.js';
import { LLMClient } from './llm/client.js';
import { VisionAnalyzer } from './llm/vision.js';
import { ReasoningEngine } from './llm/reasoning.js';
import { StateStore, fingerprint } from './memory/state-store.js';
import { HistoryStore } from './memory/history.js';
import { PageHistoryStore } from './memory/page-history.js';
import { SQLiteDatabase } from './storage/sqlite.js';
import { FileSystemStorage } from './storage/filesystem.js';
import { DomCleaner } from './collector/dom.js';
import { JsProbe } from './collector/probe.js';
import { CdpCollector } from './collector/cdp.js';
import { SnapshotCollector } from './collector/snapshot.js';
import { Explorer } from './explorer.js';
import type { Config } from './config.js';

/**
 * CLI 参数解析结果。
 *
 * 所有字段可选，仅当用户显式传入对应参数时才赋值；
 * 未传入的字段保持 undefined，由 .env 配置兜底。
 */
interface CliArgs {
  device?: string;
  appPackage?: string;
  appActivity?: string;
  maxSteps?: number;
  maxDepth?: number;
}

/**
 * 手写 argv 解析器，不引入额外依赖。
 *
 * 支持以下可选参数（均为 `--key value` 形式）：
 * - `--device <name>`         覆盖 DEVICE_NAME
 * - `--app-package <pkg>`     覆盖 APP_PACKAGE
 * - `--app-activity <act>`   覆盖 APP_ACTIVITY
 * - `--max-steps <n>`         覆盖 MAX_STEPS
 * - `--max-depth <n>`         覆盖 MAX_DEPTH
 *
 * 非法数值或缺失值会被静默跳过，回退到 .env 配置。
 *
 * @returns 解析后的 CLI 参数对象
 */
function parseArgs(): CliArgs {
  const args: CliArgs = {};
  const argv = process.argv.slice(2);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--device':
        args.device = argv[++i];
        break;
      case '--app-package':
        args.appPackage = argv[++i];
        break;
      case '--app-activity':
        args.appActivity = argv[++i];
        break;
      case '--max-steps': {
        const val = argv[++i];
        if (val !== undefined) {
          const n = Number.parseInt(val, 10);
          if (!Number.isNaN(n)) {
            args.maxSteps = n;
          }
        }
        break;
      }
      case '--max-depth': {
        const val = argv[++i];
        if (val !== undefined) {
          const n = Number.parseInt(val, 10);
          if (!Number.isNaN(n)) {
            args.maxDepth = n;
          }
        }
        break;
      }
      default:
        // 忽略未知参数
        break;
    }
  }

  return args;
}

/**
 * 将 CLI 参数应用到 process.env，覆盖 .env 中的同名变量。
 *
 * 必须在动态导入 config.ts 之前调用：config.ts 在模块加载时
 * 通过 dotenv.config() 读取 .env，而 dotenv 默认不覆盖已存在的
 * process.env 变量。因此先写入 process.env，再导入 config.ts，
 * 即可让 CLI 参数优先生效。
 *
 * @param args 解析后的 CLI 参数
 */
function applyCliOverrides(args: CliArgs): void {
  if (args.device) process.env.DEVICE_NAME = args.device;
  if (args.appPackage) process.env.APP_PACKAGE = args.appPackage;
  if (args.appActivity) process.env.APP_ACTIVITY = args.appActivity;
  if (args.maxSteps !== undefined)
    process.env.MAX_STEPS = String(args.maxSteps);
  if (args.maxDepth !== undefined)
    process.env.MAX_DEPTH = String(args.maxDepth);
}

/**
 * 程序入口。
 *
 * 流程：
 * 1. 解析 CLI 参数并覆盖 process.env
 * 2. 动态导入 config（此时 .env + CLI 覆盖均已生效）
 * 3. 创建两个 LLMClient（vision / reasoning）
 * 4. 创建 VisionAnalyzer、ReasoningEngine
 * 5. 创建 AppiumDriver、StateStore、HistoryStore、SQLiteDatabase、FileSystemStorage
 * 6. 初始化数据库、连接 driver
 * 7. 注册 SIGINT / SIGTERM 优雅退出
 * 8. 创建 Explorer 并运行
 * 9. 正常结束后清理资源
 */
async function main(): Promise<void> {
  // 1. 解析 CLI 参数
  const args = parseArgs();
  logger.info({ args }, 'CLI 参数');

  // 2. 覆盖 process.env 后动态导入 config
  applyCliOverrides(args);
  const { config }: { config: Config } = await import('./config.js');

  logger.info(
    {
      appium: config.appium,
      visionModel: config.visionModel.modelName,
      reasoningModel: config.reasoningModel.modelName,
      explore: config.explore,
    },
    '配置加载完成',
  );

  // 3. 创建 LLM 客户端（视觉 + 推理各一个实例）
  const visionClient = new LLMClient(config.visionModel);
  const reasoningClient = new LLMClient(config.reasoningModel);

  // 4. 创建视觉分析器与决策引擎
  const visionAnalyzer = new VisionAnalyzer(visionClient);
  const reasoningEngine = new ReasoningEngine(reasoningClient);

  // 5. 创建 driver、存储、记忆模块
  const driver = new AppiumDriver(
    config.appium.serverUrl,
    config.appium.deviceName,
    config.appium.appPackage,
    config.appium.appActivity,
  );
  const stateStore = new StateStore();
  const historyStore = new HistoryStore();
  const db = new SQLiteDatabase();
  const fsStorage = new FileSystemStorage();

  // 5.1 三期模块：WebView 控制、DOM 清洗、JS 探针、CDP 采集、快照聚合、时序记忆
  const webviewController = new WebViewController(driver);
  const domCleaner = new DomCleaner();
  const jsProbe = new JsProbe();
  const cdpCollector = new CdpCollector(driver);
  const snapshotCollector = new SnapshotCollector(
    driver,
    webviewController,
    visionAnalyzer,
    domCleaner,
    jsProbe,
    cdpCollector,
    fingerprint,
    fsStorage,
  );
  const pageHistoryStore = new PageHistoryStore();

  // 6. 初始化数据库 + 连接 driver
  db.init();
  await driver.connect();

  // 7. 优雅退出
  let cleanedUp = false;
  const cleanup = async (signal: string): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    logger.info({ signal }, '收到退出信号，正在清理资源...');
    try {
      pageHistoryStore.persist(db);
    } catch (err) {
      logger.error({ err }, '持久化时序记忆失败');
    }
    try {
      await driver.disconnect();
    } catch (err) {
      logger.error({ err }, '清理 driver 失败');
    }
    try {
      db.close();
    } catch (err) {
      logger.error({ err }, '关闭数据库失败');
    }
    logger.info('资源清理完成，退出');
  };

  process.on('SIGINT', () => {
    void (async () => {
      await cleanup('SIGINT');
      process.exit(0);
    })();
  });
  process.on('SIGTERM', () => {
    void (async () => {
      await cleanup('SIGTERM');
      process.exit(0);
    })();
  });

  // 8. 创建 Explorer 并运行（注入三期模块：快照聚合 + 时序记忆）
  const explorer = new Explorer(config, {
    driver,
    visionAnalyzer,
    reasoningEngine,
    stateStore,
    historyStore,
    db,
    fsStorage,
    snapshotCollector,
    pageHistoryStore,
  });

  try {
    await explorer.run();
  } finally {
    // 9. 正常结束后清理资源
    await cleanup('exit');
  }
}

main().catch((err: unknown) => {
  logger.error({ err }, '探索程序异常退出');
  process.exit(1);
});
