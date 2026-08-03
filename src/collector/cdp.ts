import { AppiumDriver } from '../driver/appium.js';
import logger from '../logger.js';

/** Console 日志捕获脚本的 window 全局变量名 */
const CONSOLE_CAPTURE_VAR = '__capturedLogs';

/**
 * 网络请求数据。
 */
export interface NetworkRequest {
  /** 请求 URL */
  url: string;
  /** HTTP 方法（performance API 不暴露方法，默认 GET） */
  method: string;
  /** 请求头（含 Cookie） */
  headers: Record<string, string>;
  /** 请求体（POST 等） */
  postData?: string;
  /** 请求 ID（由采集器生成） */
  requestId: string;
  /** 采集时间戳（ms） */
  timestamp: number;
}

/**
 * 网络响应数据。
 */
export interface NetworkResponse {
  /** 响应 URL */
  url: string;
  /** HTTP 状态码 */
  status: number;
  /** HTTP 状态文本 */
  statusText: string;
  /** 响应头 */
  headers: Record<string, string>;
  /** MIME 类型 */
  mimeType: string;
  /** 响应体摘要（前 500 字符） */
  bodySummary?: string;
  /** 请求 ID（与 NetworkRequest 对应） */
  requestId: string;
  /** 采集时间戳（ms） */
  timestamp: number;
}

/**
 * Console 日志条目。
 */
export interface ConsoleEntry {
  /** 日志级别 */
  level: 'error' | 'warning' | 'info' | 'log';
  /** 日志文本 */
  text: string;
  /** 来源 URL */
  url?: string;
  /** 来源行号 */
  lineNumber?: number;
  /** 采集时间戳（ms） */
  timestamp: number;
}

/**
 * 性能指标。
 */
export interface PerformanceMetrics {
  /** First Contentful Paint（ms） */
  FCP?: number;
  /** Largest Contentful Paint（ms） */
  LCP?: number;
  /** Time to First Byte（ms） */
  TTFB?: number;
  /** DOMContentLoaded 完成时间（ms） */
  domContentLoaded?: number;
  /** load 事件完成时间（ms） */
  load?: number;
}

/**
 * Cookie 信息。
 */
export interface CookieInfo {
  /** Cookie 名称 */
  name: string;
  /** Cookie 值 */
  value: string;
  /** 域名 */
  domain: string;
  /** 路径 */
  path: string;
  /** 是否 HttpOnly */
  httpOnly: boolean;
  /** 是否 Secure */
  secure: boolean;
}

/**
 * CDP 综合采集数据。
 */
export interface CdpData {
  /** 网络请求列表 */
  networkRequests: NetworkRequest[];
  /** 网络响应列表 */
  networkResponses: NetworkResponse[];
  /** Console 日志列表 */
  consoleEntries: ConsoleEntry[];
  /** 性能指标 */
  performanceMetrics: PerformanceMetrics;
  /** Cookie 列表 */
  cookies: CookieInfo[];
  /** document.cookie 原始值 */
  documentCookie: string;
}

/**
 * performance.getEntriesByType('resource') 返回条目的简化结构。
 */
interface PerformanceResourceEntry {
  /** 请求 URL */
  name: string;
  /** 发起类型 */
  initiatorType?: string;
  /** 持续时间（ms） */
  duration?: number;
  /** 传输大小（字节） */
  transferSize?: number;
  /** 编码后 body 大小（字节） */
  encodedBodySize?: number;
  /** 解码后 body 大小（字节） */
  decodedBodySize?: number;
  /** 响应开始时间（ms） */
  responseStart?: number;
  /** 响应结束时间（ms） */
  responseEnd?: number;
  /** 响应状态码（部分浏览器支持） */
  responseStatus?: number;
  /** Content-Type 等响应头（部分浏览器支持） */
  contentType?: string;
}

/**
 * CDP Runtime.evaluate 返回结构。
 */
interface RuntimeEvaluateResult {
  /** 执行结果 */
  result?: {
    /** 值类型 */
    type?: string;
    /** 返回值（returnByValue: true 时） */
    value?: unknown;
  };
  /** 异常详情 */
  exceptionDetails?: {
    /** 异常文本 */
    text?: string;
  };
}

/**
 * CDP Network.getAllCookies 返回结构。
 */
interface NetworkAllCookiesResult {
  /** Cookie 列表 */
  cookies?: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    httpOnly: boolean;
    secure: boolean;
  }>;
}

/**
 * CDP 数据采集器。
 *
 * 基于 Appium 切换到 WebView context 后的 chromedriver，通过 webdriverio
 * `executeScript('cdp: <method>', [params])` 执行 Chrome DevTools Protocol
 * 命令，采集网络请求/响应、Console 日志、性能指标、Cookie 等运行时数据。
 *
 * 由于 CDP 事件监听在 Appium+webdriverio 环境下受限，网络与 Console 数据
 * 优先采用 JS 注入 + performance API + 一次性 CDP 命令的轮询/快照方式采集。
 */
export class CdpCollector {
  /** 底层 webdriverio Browser 实例 */
  private readonly driver: WebdriverIO.Browser;

  /**
   * @param driver 已连接的 webdriverio Browser，或 AppiumDriver（内部调 getDriver()）
   */
  constructor(driver: WebdriverIO.Browser | AppiumDriver) {
    this.driver =
      driver instanceof AppiumDriver ? driver.getDriver() : driver;
  }

  // ===========================================================================
  // SubTask 21.1: CDP 域启用/禁用
  // ===========================================================================

  /**
   * 启用 Network、Console、Performance CDP 域。
   *
   * 执行以下 CDP 命令：
   * - `cdp: Network.enable` — 开启网络事件捕获
   * - `cdp: Console.enable` — 开启 console 事件捕获（已废弃但保持兼容）
   * - `cdp: Performance.enable` — 开启性能指标采集
   *
   * @throws 执行失败时抛出错误
   */
  async enable(): Promise<void> {
    logger.info('启用 CDP 域 (Network/Console/Performance)');
    try {
      await this.executeCdp('Network.enable');
      await this.executeCdp('Console.enable');
      await this.executeCdp('Performance.enable');
      logger.debug('CDP 域已启用');
    } catch (err) {
      logger.error({ err }, '启用 CDP 域失败');
      throw err;
    }
  }

  /**
   * 禁用 Network、Console、Performance CDP 域。
   *
   * @throws 执行失败时抛出错误
   */
  async disable(): Promise<void> {
    logger.info('禁用 CDP 域 (Network/Console/Performance)');
    try {
      await this.executeCdp('Network.disable');
      await this.executeCdp('Console.disable');
      await this.executeCdp('Performance.disable');
      logger.debug('CDP 域已禁用');
    } catch (err) {
      logger.error({ err }, '禁用 CDP 域失败');
      throw err;
    }
  }

  // ===========================================================================
  // SubTask 21.2: Network 域
  // ===========================================================================

  /**
   * 开始捕获网络请求。
   *
   * 启用 Network CDP 域并标记捕获状态。由于 CDP 事件监听在 webdriverio 中
   * 较复杂，实际网络数据通过 {@link getNetworkLog} 一次性采集。
   *
   * @throws 启用 Network 域失败时抛出错误
   */
  async startNetworkCapture(): Promise<void> {
    logger.info('启动网络捕获');
    try {
      await this.executeCdp('Network.enable');
      logger.debug('网络捕获已启动');
    } catch (err) {
      logger.error({ err }, '启动网络捕获失败');
      throw err;
    }
  }

  /**
   * 获取当前页面的网络请求与响应日志。
   *
   * 实用实现方式：
   * 1. 执行 JS `performance.getEntriesByType('resource')` 获取资源请求列表
   * 2. 通过 `cdp: Network.getAllCookies` 获取 cookie，构造请求头中的 Cookie 字段
   * 3. 每条 entry 生成 requestId，构造 NetworkRequest 与 NetworkResponse
   *
   * 注意：performance API 不暴露 HTTP 方法、请求头、响应头、响应体等内容，
   * 因此 method 默认为 'GET'，headers 仅含 Cookie，bodySummary 通常为 undefined。
   *
   * @returns `{ requests, responses }`
   */
  async getNetworkLog(): Promise<{
    requests: NetworkRequest[];
    responses: NetworkResponse[];
  }> {
    const script = `(function () {
  var entries = [];
  try {
    entries = performance.getEntriesByType('resource') || [];
  } catch (e) { entries = []; }
  var result = entries.map(function (e) {
    return {
      name: e.name || '',
      initiatorType: e.initiatorType || '',
      duration: e.duration || 0,
      transferSize: e.transferSize || 0,
      encodedBodySize: e.encodedBodySize || 0,
      decodedBodySize: e.decodedBodySize || 0,
      responseStart: e.responseStart || 0,
      responseEnd: e.responseEnd || 0,
      responseStatus: e.responseStatus || 0,
      contentType: e.contentType || ''
    };
  });
  return JSON.stringify(result);
})()`;

    let entries: PerformanceResourceEntry[] = [];
    try {
      const raw = await this.evaluate(script);
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed)) {
        entries = parsed as PerformanceResourceEntry[];
      }
    } catch (err) {
      logger.warn({ err }, '通过 performance API 获取网络条目失败');
    }

    // 获取 cookies 用于构造请求头
    let cookieHeader = '';
    try {
      const cookies = await this.getCookies();
      cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    } catch (err) {
      logger.warn({ err }, '获取 cookie 失败，请求头中将不含 Cookie');
    }

    const timestamp = Date.now();
    const requests: NetworkRequest[] = entries.map((e, i) => {
      const headers: Record<string, string> = {};
      if (cookieHeader) {
        headers['Cookie'] = cookieHeader;
      }
      return {
        url: e.name,
        method: 'GET',
        headers,
        requestId: `perf-${i}`,
        timestamp,
      };
    });

    const responses: NetworkResponse[] = entries.map((e, i) => {
      const status = e.responseStatus || 200;
      return {
        url: e.name,
        status,
        statusText: status === 0 ? 'Unknown' : 'OK',
        headers: {},
        mimeType: e.contentType || '',
        requestId: `perf-${i}`,
        timestamp,
      };
    });

    logger.debug(
      { requestCount: requests.length, responseCount: responses.length },
      '网络日志采集完成',
    );

    return { requests, responses };
  }

  /**
   * 获取所有浏览器 cookie。
   *
   * 通过 `cdp: Network.getAllCookies` 获取当前浏览器中所有可见 cookie，
   * 包括 HttpOnly cookie（这些 cookie 无法通过 document.cookie 读取）。
   *
   * @returns CookieInfo 数组
   * @throws 执行失败时抛出错误
   */
  async getCookies(): Promise<CookieInfo[]> {
    try {
      const result = await this.executeCdp('Network.getAllCookies');
      const cdpResult = result as NetworkAllCookiesResult | null;
      const cookies = cdpResult?.cookies ?? [];
      return cookies.map((c) => ({
        name: c.name || '',
        value: c.value || '',
        domain: c.domain || '',
        path: c.path || '/',
        httpOnly: !!c.httpOnly,
        secure: !!c.secure,
      }));
    } catch (err) {
      logger.error({ err }, '获取 cookies 失败');
      throw err;
    }
  }

  /**
   * 获取 document.cookie 原始值。
   *
   * 通过 `cdp: Runtime.evaluate` 执行 `document.cookie` 获取当前页面
   * 可见的 cookie 字符串（不含 HttpOnly cookie）。
   *
   * @returns document.cookie 字符串
   */
  async getDocumentCookie(): Promise<string> {
    try {
      const result = await this.evaluate('document.cookie');
      return typeof result === 'string' ? result : String(result ?? '');
    } catch (err) {
      logger.error({ err }, '获取 document.cookie 失败');
      throw err;
    }
  }

  // ===========================================================================
  // SubTask 21.3: Runtime.evaluate
  // ===========================================================================

  /**
   * 通过 CDP Runtime.evaluate 执行 JavaScript 表达式。
   *
   * 使用 `driver.executeScript('cdp: Runtime.evaluate', [{ expression, returnByValue: true }])`，
   * 自动从 CDP 响应 `{ result: { value } }` 中提取返回值。
   *
   * @param expression 要执行的 JS 表达式
   * @returns 执行结果（已解包的 value）
   * @throws 执行失败或脚本异常时抛出错误
   */
  async evaluate(expression: string): Promise<unknown> {
    const result = (await this.driver.executeScript('cdp: Runtime.evaluate', [
      { expression, returnByValue: true },
    ])) as RuntimeEvaluateResult | null;

    // 检查异常
    if (result?.exceptionDetails) {
      const msg = result.exceptionDetails.text || '未知错误';
      throw new Error(`Runtime.evaluate 异常: ${msg}`);
    }

    // 提取返回值: CDP 响应结构为 { result: { type, value } }
    if (
      result?.result &&
      typeof result.result === 'object' &&
      'value' in result.result
    ) {
      return result.result.value;
    }

    // 兜底：返回原始结果
    return result;
  }

  // ===========================================================================
  // SubTask 21.4: Console 域
  // ===========================================================================

  /**
   * 获取页面 console 日志。
   *
   * 实用实现方式（CDP 事件监听在 webdriverio 中较复杂）：
   * 1. 注入脚本覆盖 console.error/warn/info/log，将日志收集到
   *    `window.__capturedLogs` 数组
   * 2. 读取 `window.__capturedLogs` 返回
   *
   * 注意：只能捕获注入之后的 console 输出，注入前的日志无法获取。
   *
   * @returns ConsoleEntry 数组
   */
  async getConsoleLog(): Promise<ConsoleEntry[]> {
    // 注入 console 捕获脚本（幂等：已存在则跳过）
    const injectScript = `(function () {
  if (window.${CONSOLE_CAPTURE_VAR}) return;
  window.${CONSOLE_CAPTURE_VAR} = [];
  var origLog = console.log;
  var origInfo = console.info;
  var origWarn = console.warn;
  var origError = console.error;
  function parseArg(a) {
    if (a instanceof Error) return a.message;
    if (typeof a === 'object') {
      try { return JSON.stringify(a); } catch (e) { return String(a); }
    }
    return String(a);
  }
  function getCallerInfo() {
    try {
      var stack = new Error().stack || '';
      var lines = stack.split('\\n');
      var callerLine = lines[3] || lines[2] || '';
      var match = callerLine.match(/\\((.+?):(\\d+):\\d+\\)/);
      if (!match) match = callerLine.match(/at\\s+(.+?):(\\d+):\\d+/);
      if (match) {
        return { url: match[1], lineNumber: parseInt(match[2], 10) };
      }
    } catch (e) { /* skip */ }
    return {};
  }
  function push(level, args) {
    try {
      var info = getCallerInfo();
      var text = Array.prototype.map.call(args, parseArg).join(' ');
      window.${CONSOLE_CAPTURE_VAR}.push({
        level: level,
        text: text,
        url: info.url,
        lineNumber: info.lineNumber,
        timestamp: Date.now()
      });
    } catch (e) { /* skip */ }
  }
  console.log = function () { push('log', arguments); origLog.apply(console, arguments); };
  console.info = function () { push('info', arguments); origInfo.apply(console, arguments); };
  console.warn = function () { push('warning', arguments); origWarn.apply(console, arguments); };
  console.error = function () { push('error', arguments); origError.apply(console, arguments); };
})()`;

    try {
      await this.evaluate(injectScript);
    } catch (err) {
      logger.warn({ err }, '注入 console 捕获脚本失败');
    }

    // 读取捕获的日志
    const readScript = `(function () {
  var logs = window.${CONSOLE_CAPTURE_VAR} || [];
  return JSON.stringify(logs);
})()`;

    try {
      const raw = await this.evaluate(readScript);
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed)) {
        return parsed as ConsoleEntry[];
      }
      return [];
    } catch (err) {
      logger.warn({ err }, '读取 console 日志失败');
      return [];
    }
  }

  // ===========================================================================
  // SubTask 21.5: Performance 域
  // ===========================================================================

  /**
   * 获取页面性能指标。
   *
   * 通过 JS 执行 performance API 获取关键性能指标：
   * - FCP: `performance.getEntriesByName('first-contentful-paint')[0].startTime`
   * - LCP: `performance.getEntriesByName('largest-contentful-paint')[0].startTime`
   * - TTFB: `performance.timing.responseStart - performance.timing.requestStart`
   * - domContentLoaded: `performance.timing.domContentLoadedEventEnd - performance.timing.navigationStart`
   * - load: `performance.timing.loadEventEnd - performance.timing.navigationStart`
   *
   * 各字段获取失败时省略（undefined），不包含在返回对象中。
   *
   * @returns 性能指标
   */
  async getPerformanceMetrics(): Promise<PerformanceMetrics> {
    const script = `(function () {
  var t = performance.timing || {};
  var navStart = t.navigationStart || 0;
  var metrics = {};
  try {
    var fcp = performance.getEntriesByName('first-contentful-paint');
    if (fcp.length > 0 && typeof fcp[0].startTime === 'number') metrics.FCP = fcp[0].startTime;
  } catch (e) { /* skip */ }
  try {
    var lcp = performance.getEntriesByName('largest-contentful-paint');
    if (lcp.length > 0 && typeof lcp[0].startTime === 'number') metrics.LCP = lcp[0].startTime;
  } catch (e) { /* skip */ }
  if (t.responseStart && t.requestStart) metrics.TTFB = t.responseStart - t.requestStart;
  if (t.domContentLoadedEventEnd && navStart) metrics.domContentLoaded = t.domContentLoadedEventEnd - navStart;
  if (t.loadEventEnd && navStart) metrics.load = t.loadEventEnd - navStart;
  return JSON.stringify(metrics);
})()`;

    try {
      const raw = await this.evaluate(script);
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === 'object') {
        return parsed as PerformanceMetrics;
      }
      return {};
    } catch (err) {
      logger.warn({ err }, '获取性能指标失败');
      return {};
    }
  }

  // ===========================================================================
  // 综合采集
  // ===========================================================================

  /**
   * 一次性采集所有 CDP 数据。
   *
   * 依次采集网络日志、console 日志、性能指标、cookies、document.cookie，
   * 单项失败不影响其他项（捕获异常后该项返回空值），保证返回完整的 CdpData。
   *
   * @returns 完整 CDP 采集数据
   */
  async collectAll(): Promise<CdpData> {
    const data: CdpData = {
      networkRequests: [],
      networkResponses: [],
      consoleEntries: [],
      performanceMetrics: {},
      cookies: [],
      documentCookie: '',
    };

    try {
      const networkLog = await this.getNetworkLog();
      data.networkRequests = networkLog.requests;
      data.networkResponses = networkLog.responses;
    } catch (err) {
      logger.warn({ err }, '采集网络日志失败，该项返回空数组');
    }

    try {
      data.consoleEntries = await this.getConsoleLog();
    } catch (err) {
      logger.warn({ err }, '采集 console 日志失败，该项返回空数组');
    }

    try {
      data.performanceMetrics = await this.getPerformanceMetrics();
    } catch (err) {
      logger.warn({ err }, '采集性能指标失败，该项返回空对象');
    }

    try {
      data.cookies = await this.getCookies();
    } catch (err) {
      logger.warn({ err }, '采集 cookies 失败，该项返回空数组');
    }

    try {
      data.documentCookie = await this.getDocumentCookie();
    } catch (err) {
      logger.warn({ err }, '采集 document.cookie 失败，该项返回空字符串');
    }

    logger.info(
      {
        requestCount: data.networkRequests.length,
        responseCount: data.networkResponses.length,
        consoleCount: data.consoleEntries.length,
        cookieCount: data.cookies.length,
        hasDocCookie: data.documentCookie.length > 0,
      },
      'CDP 综合采集完成',
    );

    return data;
  }

  // ===========================================================================
  // 内部工具方法
  // ===========================================================================

  /**
   * 执行 CDP 命令。
   *
   * 将 `driver.executeScript('cdp: <method>', [params])` 封装为通用方法，
   * 无参数时传空数组。
   *
   * @param method CDP 方法名（如 'Network.enable'）
   * @param params 命令参数（可选）
   * @returns CDP 响应
   */
  private async executeCdp(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    const args = params ? [params] : [];
    return await this.driver.executeScript(`cdp: ${method}`, args);
  }
}

export default CdpCollector;
