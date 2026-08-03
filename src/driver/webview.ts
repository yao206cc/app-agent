import logger from '../logger.js';
import type { AppiumDriver } from './appium.js';

/** NATIVE_APP context 名称 */
const NATIVE_APP_CONTEXT = 'NATIVE_APP';
/** WebView context 名称前缀 */
const WEBVIEW_PREFIX = 'WEBVIEW_';
/** 轮询 document.readyState 的间隔（ms） */
const READY_STATE_POLL_INTERVAL_MS = 500;
/** waitForPageReady 默认超时（ms） */
const DEFAULT_READY_TIMEOUT_MS = 10000;

/**
 * WebView 检测与切换控制器。
 *
 * 基于 AppiumDriver 暴露的底层 webdriverio driver，提供：
 * - 检测当前是否存在 WEBVIEW_xxx context
 * - 切换到 WebView / NATIVE_APP context
 * - 切换后等待页面 DOM 就绪
 * - chromedriver 可用性校验
 */
export class WebViewController {
  /** 关联的 AppiumDriver 实例 */
  private readonly appium: AppiumDriver;

  /**
   * @param appium 已连接的 AppiumDriver 实例
   */
  constructor(appium: AppiumDriver) {
    this.appium = appium;
  }

  /**
   * 获取当前所有 context 名称（NATIVE_APP / WEBVIEW_xxx）。
   *
   * 调用 webdriverio `getContexts()`，将返回的 context 项统一规整为字符串数组
   * （DetailedContext 取其 `id` 字段）。
   *
   * @returns context 名称数组
   * @throws 调用失败时抛出错误
   */
  async getContexts(): Promise<string[]> {
    const driver = this.appium.getDriver();
    const contexts = await driver.getContexts();
    const names: string[] = [];
    for (const ctx of contexts) {
      if (typeof ctx === 'string') {
        names.push(ctx);
      } else if (ctx != null && typeof ctx === 'object' && typeof ctx.id === 'string') {
        names.push(ctx.id);
      }
    }
    logger.debug({ contexts: names }, '获取 context 列表成功');
    return names;
  }

  /**
   * 检测当前是否存在 WEBVIEW_xxx context。
   *
   * @returns 存在返回 true，否则 false
   * @throws 获取 context 失败时抛出错误
   */
  async hasWebViewContext(): Promise<boolean> {
    const contexts = await this.getContexts();
    return contexts.some((name) => name.startsWith(WEBVIEW_PREFIX));
  }

  /**
   * 返回第一个 WEBVIEW_xxx context 名称。
   *
   * @returns 存在返回 context 名，没有返回 null
   * @throws 获取 context 失败时抛出错误
   */
  async getWebViewContext(): Promise<string | null> {
    const contexts = await this.getContexts();
    return contexts.find((name) => name.startsWith(WEBVIEW_PREFIX)) ?? null;
  }

  /**
   * 切换到指定 context。
   *
   * @param contextName 目标 context 名称（如 `WEBVIEW_xxx` 或 `NATIVE_APP`）
   * @throws 切换失败时抛出错误
   */
  async switchToContext(contextName: string): Promise<void> {
    const driver = this.appium.getDriver();
    logger.info({ context: contextName }, '切换 context');
    try {
      await driver.switchContext(contextName);
      logger.debug({ context: contextName }, '切换 context 成功');
    } catch (err) {
      logger.error({ context: contextName, err }, '切换 context 失败');
      throw err;
    }
  }

  /**
   * 便捷方法：自动检测并切换到第一个 WebView context。
   *
   * @returns 切换成功返回 true；不存在 WebView 返回 false
   * @throws 切换失败时抛出错误
   */
  async switchToWebView(): Promise<boolean> {
    const webview = await this.getWebViewContext();
    if (webview === null) {
      logger.info('未检测到 WebView context，跳过切换');
      return false;
    }
    await this.switchToContext(webview);
    return true;
  }

  /**
   * 切回 NATIVE_APP context。
   *
   * @throws 切换失败时抛出错误
   */
  async switchToNative(): Promise<void> {
    await this.switchToContext(NATIVE_APP_CONTEXT);
  }

  /**
   * 切换到 WebView 后等待页面 DOM 就绪。
   *
   * 轮询执行 JS `document.readyState`，直到返回 `'complete'` 或超时。
   * 每 500ms 轮询一次。读取 readyState 失败时不会立即抛出，会继续轮询直到超时。
   *
   * @param timeoutMs 超时时间（ms），默认 10000
   * @throws 超时仍未就绪时抛出错误
   */
  async waitForPageReady(timeoutMs: number = DEFAULT_READY_TIMEOUT_MS): Promise<void> {
    const driver = this.appium.getDriver();
    const deadline = Date.now() + timeoutMs;
    logger.info({ timeoutMs }, '等待 WebView 页面就绪');

    while (Date.now() < deadline) {
      try {
        const readyState = await driver.execute('return document.readyState');
        if (readyState === 'complete') {
          logger.debug('页面已就绪 (document.readyState === complete)');
          return;
        }
      } catch (err) {
        logger.warn({ err }, '读取 document.readyState 失败，将继续轮询');
      }
      await this.sleep(READY_STATE_POLL_INTERVAL_MS);
    }

    throw new Error(`等待 WebView 页面就绪超时（${timeoutMs}ms）`);
  }

  /**
   * 便捷方法：切换到 WebView 并等待页面就绪。
   *
   * @returns 切换并就绪成功返回 true；不存在 WebView 返回 false
   * @throws 切换或等待失败时抛出错误
   */
  async switchToWebViewAndReady(): Promise<boolean> {
    const switched = await this.switchToWebView();
    if (!switched) {
      return false;
    }
    await this.waitForPageReady();
    return true;
  }

  /**
   * 校验 chromedriver 是否可用。
   *
   * 尝试切换到 WebView 执行简单 JS（`1+1`），成功说明 chromedriver 版本匹配；
   * 失败通常意味着 chromedriver 版本与 WebView 不匹配。校验过程中发生的错误
   * 不会抛出，而是通过返回的 `message` 体现。
   *
   * @returns `{ ok, message }`
   */
  async validateChromeDriver(): Promise<{ ok: boolean; message: string }> {
    const driver = this.appium.getDriver();
    const webview = await this.getWebViewContext();
    if (webview === null) {
      return {
        ok: false,
        message: '未检测到 WebView context，无法校验 chromedriver',
      };
    }

    try {
      await driver.switchContext(webview);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        message: `chromedriver 版本不匹配，切换 WebView 失败：${msg}`,
      };
    }

    try {
      const result = await driver.execute('return 1 + 1');
      if (result === 2) {
        return { ok: true, message: 'chromedriver 正常' };
      }
      return {
        ok: false,
        message: `chromedriver 校验异常：JS 返回值非预期 (${String(result)})`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        message: `chromedriver 版本不匹配，执行 JS 失败：${msg}`,
      };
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
