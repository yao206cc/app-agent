import { remote } from 'webdriverio';
import logger from '../logger.js';
import type { SwipeDirection } from '../types.js';

/** 当前前台应用信息 */
export interface CurrentAppInfo {
  package: string;
  activity: string;
}

/** Android Home 键 keycode */
const KEYCODE_HOME = 3;

/** 截图失败最大重试次数（首次 + 2 次重试） */
const SCREENSHOT_MAX_RETRIES = 2;
/** 点击超时最大重试次数（首次 + 1 次重试） */
const TAP_MAX_RETRIES = 1;
/** 操作重试间隔（ms） */
const RETRY_INTERVAL_MS = 500;
/** 按压/点击保持时长（ms） */
const TAP_DURATION_MS = 100;
/** 滑动动画时长（ms） */
const SWIPE_DURATION_MS = 800;
/** 滑动距离占屏幕对应边长的比例 */
const SWIPE_RATIO = 0.8;
/** 默认 Appium 端口 */
const DEFAULT_APPIUM_PORT = 4723;

/**
 * Appium 设备控制层。
 *
 * 封装 webdriverio 连接与 Android 设备交互，提供截图、点击、滑动、
 * 返回、Home、启动 app 等基础能力，并内置截图/点击重试与结构化日志。
 */
export class AppiumDriver {
  /** webdriverio Browser 实例，未连接时为 null */
  private driver: WebdriverIO.Browser | null = null;

  /** 连接参数 */
  private readonly options: {
    serverUrl: string;
    deviceName: string;
    appPackage: string;
    appActivity: string;
  };

  /**
   * @param serverUrl    Appium server URL，例如 http://localhost:4723
   * @param deviceName   目标设备名称
   * @param appPackage   目标 app 包名
   * @param appActivity  目标 app Activity
   */
  constructor(
    serverUrl: string,
    deviceName: string,
    appPackage: string,
    appActivity: string,
  ) {
    this.options = { serverUrl, deviceName, appPackage, appActivity };
  }

  /**
   * 建立 webdriverio 连接。
   *
   * 使用 UiAutomator2 自动化引擎连接 Android 设备，capabilities 中
   * 关闭 noReset 以保留应用数据，并设置 300s 命令超时。
   *
   * @throws 连接失败时抛出错误
   */
  async connect(): Promise<void> {
    const { serverUrl, deviceName, appPackage, appActivity } = this.options;
    logger.info(
      { serverUrl, deviceName, appPackage, appActivity },
      '正在连接 Appium server',
    );

    const { protocol, hostname, port, path } = this.parseServerUrl(serverUrl);

    this.driver = await remote({
      protocol,
      hostname,
      port,
      path,
      capabilities: {
        platformName: 'Android',
        'appium:automationName': 'UiAutomator2',
        'appium:deviceName': deviceName,
        'appium:appPackage': appPackage,
        'appium:appActivity': appActivity,
        'appium:noReset': true,
        'appium:newCommandTimeout': 300,
      },
    });

    logger.info(
      { sessionId: this.driver.sessionId },
      'Appium session 已建立',
    );
  }

  /**
   * 关闭 Appium driver session，释放远端资源。
   * 即使关闭失败也会清空本地 driver 引用，保证可重连。
   */
  async disconnect(): Promise<void> {
    if (this.driver === null) {
      return;
    }
    logger.info('正在关闭 Appium session');
    try {
      await this.driver.deleteSession();
      logger.info('Appium session 已关闭');
    } catch (err) {
      logger.error({ err }, '关闭 Appium session 失败');
    } finally {
      this.driver = null;
    }
  }

  /**
   * 获取底层 webdriverio Browser 实例。
   *
   * 供需要直接调用 webdriverio API 的模块（如 WebView context 控制）使用。
   * 调用前会校验 driver 已连接。
   *
   * @returns webdriverio Browser 实例
   * @throws 未连接时抛出错误
   */
  getDriver(): WebdriverIO.Browser {
    this.ensureConnected();
    return this.driver as WebdriverIO.Browser;
  }

  /**
   * 获取当前屏幕截图。
   *
   * 调用 webdriverio `takeScreenshot()` 返回 base64 字符串并转换为 Buffer。
   * 失败时自动重试 2 次（共 3 次尝试），每次间隔 500ms。
   *
   * @returns PNG 截图的 Buffer
   * @throws 重试耗尽后抛出最后一次错误
   */
  async screenshot(): Promise<Buffer> {
    this.ensureConnected();
    const driver = this.driver as WebdriverIO.Browser;

    let lastError: unknown = null;
    for (let attempt = 0; attempt <= SCREENSHOT_MAX_RETRIES; attempt++) {
      try {
        const base64 = await driver.takeScreenshot();
        const buffer = Buffer.from(base64, 'base64');
        logger.debug({ attempt, size: buffer.length }, '截图成功');
        return buffer;
      } catch (err) {
        lastError = err;
        logger.warn({ attempt, err }, '截图失败，准备重试');
        if (attempt < SCREENSHOT_MAX_RETRIES) {
          await this.sleep(RETRY_INTERVAL_MS);
        }
      }
    }

    logger.error({ err: lastError }, '截图重试耗尽，仍然失败');
    throw lastError instanceof Error
      ? lastError
      : new Error('截图失败：未知错误');
  }

  /**
   * 获取当前前台应用的 package 与 activity。
   *
   * 通过 Appium mobile 命令 `getCurrentPackage()` / `getCurrentActivity()` 获取，
   * 二者并行调用以减少耗时。
   *
   * @returns `{ package, activity }`
   * @throws 获取失败时抛出错误
   */
  async getCurrentApp(): Promise<CurrentAppInfo> {
    this.ensureConnected();
    const driver = this.driver as WebdriverIO.Browser;

    try {
      const [pkg, activity] = await Promise.all([
        driver.getCurrentPackage(),
        driver.getCurrentActivity(),
      ]);
      logger.debug({ package: pkg, activity }, '获取当前应用信息成功');
      return { package: pkg, activity };
    } catch (err) {
      logger.error({ err }, '获取当前应用信息失败');
      throw err;
    }
  }

  /**
   * 在指定屏幕坐标处执行点击。
   *
   * 使用 pointer (touch) action 模拟单指点击：移动到目标位置 → 按下 →
   * 短暂停留 → 抬起。超时失败时自动重试 1 次（共 2 次尝试）。
   *
   * @param x  屏幕 x 坐标（像素）
   * @param y  屏幕 y 坐标（像素）
   * @throws 重试耗尽后抛出最后一次错误
   */
  async tap(x: number, y: number): Promise<void> {
    this.ensureConnected();
    const driver = this.driver as WebdriverIO.Browser;

    let lastError: unknown = null;
    for (let attempt = 0; attempt <= TAP_MAX_RETRIES; attempt++) {
      try {
        logger.info({ x, y, attempt }, '执行点击');
        await driver
          .action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x, y })
          .down()
          .pause(TAP_DURATION_MS)
          .up()
          .perform();
        logger.debug({ x, y, attempt }, '点击成功');
        return;
      } catch (err) {
        lastError = err;
        logger.warn({ x, y, attempt, err }, '点击失败，准备重试');
        if (attempt < TAP_MAX_RETRIES) {
          await this.sleep(RETRY_INTERVAL_MS);
        }
      }
    }

    logger.error({ x, y, err: lastError }, '点击重试耗尽，仍然失败');
    throw lastError instanceof Error
      ? lastError
      : new Error('点击失败：未知错误');
  }

  /**
   * 向指定方向滑动屏幕。
   *
   * 先获取窗口尺寸，以屏幕中心为基准、按 SWIPE_RATIO 计算起止坐标，
   * 使用 pointer (touch) action 执行滑动：移动到起点 → 按下 → 滑动到终点 → 抬起。
   *
   * 方向语义（手指移动方向）：
   * - `up`    从下到上（查看下方内容）
   * - `down`  从上到下（查看上方内容）
   * - `left`  从右到左（查看右侧内容）
   * - `right` 从左到右（查看左侧内容）
   *
   * @param direction 滑动方向
   * @throws 滑动失败时抛出错误
   */
  async swipe(direction: SwipeDirection): Promise<void> {
    this.ensureConnected();
    const driver = this.driver as WebdriverIO.Browser;

    const { width, height } = await driver.getWindowSize();
    const cx = Math.floor(width / 2);
    const cy = Math.floor(height / 2);
    const dx = Math.floor((width * SWIPE_RATIO) / 2);
    const dy = Math.floor((height * SWIPE_RATIO) / 2);

    let startX = cx;
    let startY = cy;
    let endX = cx;
    let endY = cy;

    switch (direction) {
      case 'up':
        startY = cy + dy;
        endY = cy - dy;
        break;
      case 'down':
        startY = cy - dy;
        endY = cy + dy;
        break;
      case 'left':
        startX = cx + dx;
        endX = cx - dx;
        break;
      case 'right':
        startX = cx - dx;
        endX = cx + dx;
        break;
      default: {
        const exhaustive: never = direction;
        throw new Error(`不支持的滑动方向: ${String(exhaustive)}`);
      }
    }

    logger.info(
      { direction, startX, startY, endX, endY },
      '执行滑动',
    );

    try {
      await driver
        .action('pointer', { parameters: { pointerType: 'touch' } })
        .move({ x: startX, y: startY })
        .down()
        .pause(TAP_DURATION_MS)
        .move({ duration: SWIPE_DURATION_MS, x: endX, y: endY })
        .up()
        .perform();
      logger.debug({ direction }, '滑动成功');
    } catch (err) {
      logger.error({ direction, err }, '滑动失败');
      throw err;
    }
  }

  /**
   * 触发系统返回键（W3C Back 命令）。
   *
   * @throws 调用失败时抛出错误
   */
  async back(): Promise<void> {
    this.ensureConnected();
    const driver = this.driver as WebdriverIO.Browser;

    logger.info('执行返回');
    try {
      await driver.back();
      logger.debug('返回成功');
    } catch (err) {
      logger.error({ err }, '返回失败');
      throw err;
    }
  }

  /**
   * 触发系统 Home 键。
   *
   * 通过 `mobile: pressKey` 执行 Android keycode 3（KEYCODE_HOME）。
   *
   * @throws 调用失败时抛出错误
   */
  async home(): Promise<void> {
    this.ensureConnected();
    const driver = this.driver as WebdriverIO.Browser;

    logger.info('执行 Home');
    try {
      await driver.execute('mobile: pressKey', { keycode: KEYCODE_HOME });
      logger.debug('Home 成功');
    } catch (err) {
      logger.error({ err }, 'Home 失败');
      throw err;
    }
  }

  /**
   * 启动指定 app 的 Activity。
   *
   * 通过 `mobile: shell` 执行 `am start -n <package>/<activity>`。
   *
   * @param packageName  目标 app 包名
   * @param activity     目标 Activity（全限定名或相对名）
   * @throws 启动失败时抛出错误
   */
  async launchApp(packageName: string, activity: string): Promise<void> {
    this.ensureConnected();
    const driver = this.driver as WebdriverIO.Browser;

    logger.info({ package: packageName, activity }, '启动 app');
    try {
      await driver.execute('mobile: shell', {
        command: 'am',
        args: ['start', '-n', `${packageName}/${activity}`],
      });
      logger.debug({ package: packageName, activity }, '启动 app 成功');
    } catch (err) {
      logger.error(
        { package: packageName, activity, err },
        '启动 app 失败',
      );
      throw err;
    }
  }

  /**
   * 解析 Appium server URL 为 webdriverio 连接参数。
   *
   * @param serverUrl 形如 `http://localhost:4723` 或 `http://host:port/wd/hub`
   * @returns `{ protocol, hostname, port, path }`
   */
  private parseServerUrl(serverUrl: string): {
    protocol: string;
    hostname: string;
    port: number;
    path: string;
  } {
    const parsed = new URL(serverUrl);
    return {
      protocol: parsed.protocol.replace(':', ''),
      hostname: parsed.hostname,
      port: parsed.port
        ? Number.parseInt(parsed.port, 10)
        : DEFAULT_APPIUM_PORT,
      path: parsed.pathname === '' ? '/' : parsed.pathname,
    };
  }

  /**
   * 确保 driver 已连接，否则抛出明确错误。
   */
  private ensureConnected(): void {
    if (this.driver === null) {
      throw new Error('AppiumDriver 未连接，请先调用 connect()');
    }
  }

  /**
   * 延时工具。
   * @param ms 毫秒数
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
