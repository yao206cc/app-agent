import logger from '../logger.js';

/**
 * 执行 JS 脚本的函数类型。
 *
 * 由调用方提供，实际通常是 Appium 的 executeScript 或 CDP 的
 * Runtime.evaluate（配合 awaitPromise）。函数需保证：
 * - 同步脚本：返回值的 Promise（解析为 JSON 字符串或已解析对象）
 * - 异步脚本（返回 Promise）：完整 await 后再 resolve
 */
export type ExecuteJsFn = (script: string) => Promise<unknown>;

/** 背景图 URL 探测的单个超时时间（ms） */
const BG_IMAGE_PROBE_TIMEOUT_MS = 3000;

/** 全屏遮罩判定阈值：元素覆盖 viewport 的百分比下限 */
const FULLSCREEN_OVERLAY_COVERAGE_THRESHOLD = 80;

/**
 * img 探针结果。
 */
export interface ImageProbeResult {
  /** 图片源地址 */
  src: string;
  /** 当前生效源（响应式 srcset 选中的地址） */
  currentSrc: string;
  /** 浏览器是否已完成加载 */
  complete: boolean;
  /** 图片原始宽度 */
  naturalWidth: number;
  /** 图片原始高度 */
  naturalHeight: number;
  /** 是否加载成功：complete && naturalWidth > 0 */
  ok: boolean;
}

/**
 * 背景图探针结果。
 */
export interface BackgroundImageProbeResult {
  /** 元素选择器摘要 */
  element: string;
  /** 原始 background-image 计算值 */
  backgroundImage: string;
  /** 从 background-image 中提取的 URL */
  url: string;
  /** 通过 Image 对象加载探测的可访问性结果 */
  loadable: boolean;
}

/**
 * 交互元素探针结果。
 */
export interface InteractiveElementProbeResult {
  /** 元素选择器摘要 */
  selector: string;
  /** 元素标签名 */
  tag: string;
  /** 元素可见文本（截断至 50 字符） */
  text: string;
  /** 是否被 disabled 属性禁用 */
  disabled: boolean;
  /** getComputedStyle 的 pointer-events 值 */
  pointerEvents: string;
  /** aria-disabled 是否为 true */
  ariaDisabled: boolean;
  /** 是否可交互：!disabled && pointerEvents !== 'none' && !ariaDisabled */
  isInteractive: boolean;
}

/**
 * 全屏遮罩检测结果。
 */
export interface FullScreenOverlayResult {
  /** 是否检测到全屏遮罩 */
  found: boolean;
  /** 遮罩元素选择器摘要 */
  selector: string;
  /** 遮罩元素 z-index */
  zIndex: number;
  /** 覆盖 viewport 的百分比 */
  coveragePercent: number;
}

/**
 * 综合探针结果。
 */
export interface ProbeResult {
  /** img 探针结果 */
  images: ImageProbeResult[];
  /** 背景图探针结果 */
  backgroundImages: BackgroundImageProbeResult[];
  /** 交互元素探针结果 */
  interactiveElements: InteractiveElementProbeResult[];
  /** 全屏遮罩检测结果，无遮罩时为 null */
  fullScreenOverlay: FullScreenOverlayResult | null;
}

/**
 * JS 探针注入模块。
 *
 * 通过生成在浏览器（WebView）中执行的纯 JS 脚本字符串，由调用方提供的
 * executeJs 函数注入执行，收集 img 加载状态、背景图可访问性、交互元素
 * 可用性、全屏遮罩等运行时信息，供异常检测（四期）使用。
 *
 * 所有探针脚本均为 IIFE 形式、defensive（元素缺失不抛错），返回 JSON
 * 字符串（背景图探针因需异步加载探测，返回 Promise<string>）。
 */
export class JsProbe {
  /**
   * 生成 img 探针脚本。
   *
   * 遍历 document.images，采集每个 img 的 src/currentSrc/complete/
   * naturalWidth/naturalHeight，并计算 ok = complete && naturalWidth > 0。
   *
   * @returns 在浏览器执行的 IIFE 脚本字符串，返回 JSON 字符串
   */
  getImageProbeScript(): string {
    return String.raw`(function () {
  var results = [];
  var images = [];
  try { images = document.images || []; } catch (e) { images = []; }
  for (var i = 0; i < images.length; i++) {
    try {
      var img = images[i];
      var src = img.src || '';
      var currentSrc = img.currentSrc || src;
      var complete = !!img.complete;
      var naturalWidth = img.naturalWidth || 0;
      var naturalHeight = img.naturalHeight || 0;
      var ok = complete && naturalWidth > 0;
      results.push({
        src: src,
        currentSrc: currentSrc,
        complete: complete,
        naturalWidth: naturalWidth,
        naturalHeight: naturalHeight,
        ok: ok
      });
    } catch (e) { /* skip */ }
  }
  return JSON.stringify(results);
})()`;
  }

  /**
   * 执行 img 探针。
   *
   * @param executeJs - 由调用方提供的 JS 执行函数
   * @returns ImageProbeResult 数组
   */
  async probeImages(executeJs: ExecuteJsFn): Promise<ImageProbeResult[]> {
    const result = await this.runProbe<ImageProbeResult[]>(
      executeJs,
      this.getImageProbeScript(),
    );
    return Array.isArray(result) ? result : [];
  }

  /**
   * 生成背景图探针脚本。
   *
   * 遍历所有元素，取 getComputedStyle 的 background-image，提取其中的
   * url()。对每个 URL 用 Image 对象加载探测可访问性（fetch 有 CORS
   * 限制故改用 Image 加载；data: URI 视为内联可访问）。脚本为异步 IIFE，
   * 返回 Promise<string>（解析为 JSON 字符串）。
   *
   * @returns 在浏览器执行的异步 IIFE 脚本字符串
   */
  getBackgroundImageProbeScript(): string {
    return String.raw`(function () {
  function describeSelector(el) {
    try {
      if (el.id) return '#' + el.id;
      var tag = (el.tagName || '').toLowerCase();
      var cls = '';
      if (el.className && typeof el.className === 'string') {
        cls = el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.');
      }
      if (cls) return tag + '.' + cls;
      return tag || 'unknown';
    } catch (e) {
      return 'unknown';
    }
  }
  function extractUrls(bg) {
    var urls = [];
    if (!bg || bg === 'none') return urls;
    var re = /url\((['"]?)([^'")]+)\1\)/g;
    var m;
    while ((m = re.exec(bg)) !== null) {
      urls.push(m[2]);
    }
    return urls;
  }
  function probeUrl(url, timeout) {
    return new Promise(function (resolve) {
      try {
        var img = new Image();
        var done = false;
        var timer = setTimeout(function () {
          if (!done) { done = true; resolve(false); }
        }, timeout);
        img.onload = function () {
          if (!done) { done = true; clearTimeout(timer); resolve(true); }
        };
        img.onerror = function () {
          if (!done) { done = true; clearTimeout(timer); resolve(false); }
        };
        img.src = url;
      } catch (e) {
        resolve(false);
      }
    });
  }
  var candidates = [];
  try {
    var els = document.querySelectorAll('*');
    for (var i = 0; i < els.length; i++) {
      try {
        var el = els[i];
        var bg = window.getComputedStyle(el).backgroundImage;
        var urls = extractUrls(bg);
        for (var j = 0; j < urls.length; j++) {
          candidates.push({
            element: describeSelector(el),
            backgroundImage: bg,
            url: urls[j]
          });
        }
      } catch (e) { /* skip */ }
    }
  } catch (e) { /* skip */ }
  var urlMap = {};
  candidates.forEach(function (c) { urlMap[c.url] = true; });
  var uniqueUrls = Object.keys(urlMap);
  return Promise.all(uniqueUrls.map(function (url) {
    if (/^data:/i.test(url)) {
      return Promise.resolve([url, true]);
    }
    return probeUrl(url, ${BG_IMAGE_PROBE_TIMEOUT_MS}).then(function (ok) {
      return [url, ok];
    });
  })).then(function (pairs) {
    var loadable = {};
    pairs.forEach(function (p) { loadable[p[0]] = p[1]; });
    var results = candidates.map(function (c) {
      return {
        element: c.element,
        backgroundImage: c.backgroundImage,
        url: c.url,
        loadable: !!loadable[c.url]
      };
    });
    return JSON.stringify(results);
  });
})()`;
  }

  /**
   * 执行背景图探针。
   *
   * @param executeJs - 由调用方提供的 JS 执行函数（需支持 await Promise）
   * @returns BackgroundImageProbeResult 数组
   */
  async probeBackgroundImages(
    executeJs: ExecuteJsFn,
  ): Promise<BackgroundImageProbeResult[]> {
    const result = await this.runProbe<BackgroundImageProbeResult[]>(
      executeJs,
      this.getBackgroundImageProbeScript(),
    );
    return Array.isArray(result) ? result : [];
  }

  /**
   * 生成交互元素探针脚本。
   *
   * 遍历 button、a、input、select、textarea 及 [role="button"]、[onclick]
   * 等可交互元素，检查 disabled、getComputedStyle('pointer-events')、
   * aria-disabled，计算 isInteractive。
   *
   * @returns 在浏览器执行的 IIFE 脚本字符串，返回 JSON 字符串
   */
  getInteractiveElementProbeScript(): string {
    return String.raw`(function () {
  var results = [];
  var els = [];
  try {
    els = document.querySelectorAll('button, a, input, select, textarea, [role="button"], [onclick]');
  } catch (e) { els = []; }
  function describeSelector(el) {
    try {
      if (el.id) return '#' + el.id;
      var tag = (el.tagName || '').toLowerCase();
      var cls = '';
      if (el.className && typeof el.className === 'string') {
        cls = el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.');
      }
      if (cls) return tag + '.' + cls;
      return tag || 'unknown';
    } catch (e) {
      return 'unknown';
    }
  }
  function getText(el) {
    try {
      var t = (el.innerText || el.textContent || '').trim();
      return t.length > 50 ? t.slice(0, 50) + '...' : t;
    } catch (e) {
      return '';
    }
  }
  for (var i = 0; i < els.length; i++) {
    try {
      var el = els[i];
      var disabled = !!el.disabled;
      var pointerEvents = '';
      try { pointerEvents = window.getComputedStyle(el).pointerEvents || ''; } catch (e) { pointerEvents = ''; }
      var ariaDisabled = el.getAttribute('aria-disabled') === 'true';
      var isInteractive = !disabled && pointerEvents !== 'none' && !ariaDisabled;
      results.push({
        selector: describeSelector(el),
        tag: (el.tagName || '').toLowerCase(),
        text: getText(el),
        disabled: disabled,
        pointerEvents: pointerEvents,
        ariaDisabled: ariaDisabled,
        isInteractive: isInteractive
      });
    } catch (e) { /* skip */ }
  }
  return JSON.stringify(results);
})()`;
  }

  /**
   * 执行交互元素探针。
   *
   * @param executeJs - 由调用方提供的 JS 执行函数
   * @returns InteractiveElementProbeResult 数组
   */
  async probeInteractiveElements(
    executeJs: ExecuteJsFn,
  ): Promise<InteractiveElementProbeResult[]> {
    const result = await this.runProbe<InteractiveElementProbeResult[]>(
      executeJs,
      this.getInteractiveElementProbeScript(),
    );
    return Array.isArray(result) ? result : [];
  }

  /**
   * 生成全屏遮罩检测脚本。
   *
   * 查找 z-index > 0 且 getBoundingClientRect 覆盖 viewport 80%+ 的可见元素，
   * 在其中选取 z-index 最高者。无匹配时返回 JSON.stringify(null)。
   *
   * @returns 在浏览器执行的 IIFE 脚本字符串，返回 JSON 字符串
   */
  getFullScreenOverlayScript(): string {
    return String.raw`(function () {
  function describeSelector(el) {
    try {
      if (el.id) return '#' + el.id;
      var tag = (el.tagName || '').toLowerCase();
      var cls = '';
      if (el.className && typeof el.className === 'string') {
        cls = el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.');
      }
      if (cls) return tag + '.' + cls;
      return tag || 'unknown';
    } catch (e) {
      return 'unknown';
    }
  }
  function getZIndex(el) {
    try {
      var v = window.getComputedStyle(el).zIndex;
      if (v === 'auto' || v === null || v === undefined) return 0;
      var n = parseInt(v, 10);
      return isNaN(n) ? 0 : n;
    } catch (e) {
      return 0;
    }
  }
  var viewportW = window.innerWidth || document.documentElement.clientWidth || 0;
  var viewportH = window.innerHeight || document.documentElement.clientHeight || 0;
  var viewportArea = viewportW * viewportH;
  if (viewportArea <= 0) return JSON.stringify(null);
  var best = null;
  try {
    var els = document.querySelectorAll('*');
    for (var i = 0; i < els.length; i++) {
      try {
        var el = els[i];
        var z = getZIndex(el);
        if (z <= 0) continue;
        var rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        var style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        var area = rect.width * rect.height;
        var coverage = (area / viewportArea) * 100;
        if (coverage >= ${FULLSCREEN_OVERLAY_COVERAGE_THRESHOLD}) {
          if (best === null || z > best.zIndex) {
            best = { element: el, zIndex: z, coveragePercent: coverage };
          }
        }
      } catch (e) { /* skip */ }
    }
  } catch (e) { /* skip */ }
  if (best === null) return JSON.stringify(null);
  var result = {
    found: true,
    selector: describeSelector(best.element),
    zIndex: best.zIndex,
    coveragePercent: Math.round(best.coveragePercent * 100) / 100
  };
  return JSON.stringify(result);
})()`;
  }

  /**
   * 执行全屏遮罩检测。
   *
   * @param executeJs - 由调用方提供的 JS 执行函数
   * @returns 检测到遮罩返回 FullScreenOverlayResult，否则返回 null
   */
  async probeFullScreenOverlay(
    executeJs: ExecuteJsFn,
  ): Promise<FullScreenOverlayResult | null> {
    const result = await this.runProbe<FullScreenOverlayResult | null>(
      executeJs,
      this.getFullScreenOverlayScript(),
    );
    if (result && typeof result === 'object' && result.found === true) {
      return result;
    }
    return null;
  }

  /**
   * 依次执行所有探针并聚合结果。
   *
   * 单个探针失败不影响其他探针：捕获异常后记录日志并以空数组（或 null）
   * 兜底，保证返回完整的 ProbeResult 结构。
   *
   * @param executeJs - 由调用方提供的 JS 执行函数
   * @returns 综合探针结果
   */
  async probeAll(executeJs: ExecuteJsFn): Promise<ProbeResult> {
    const result: ProbeResult = {
      images: [],
      backgroundImages: [],
      interactiveElements: [],
      fullScreenOverlay: null,
    };

    try {
      result.images = await this.probeImages(executeJs);
    } catch (err) {
      logger.warn({ err }, 'img 探针执行失败，返回空数组');
    }

    try {
      result.backgroundImages = await this.probeBackgroundImages(executeJs);
    } catch (err) {
      logger.warn({ err }, '背景图探针执行失败，返回空数组');
    }

    try {
      result.interactiveElements = await this.probeInteractiveElements(executeJs);
    } catch (err) {
      logger.warn({ err }, '交互元素探针执行失败，返回空数组');
    }

    try {
      result.fullScreenOverlay = await this.probeFullScreenOverlay(executeJs);
    } catch (err) {
      logger.warn({ err }, '全屏遮罩探针执行失败，返回 null');
    }

    return result;
  }

  /**
   * 执行探针脚本并解析结果。
   *
   * 兼容 executeJs 返回 JSON 字符串或已解析对象两种情况：
   * - 字符串：JSON.parse 解析
   * - 非字符串：直接作为已解析值返回
   *
   * @param executeJs - 由调用方提供的 JS 执行函数
   * @param script    - 在浏览器执行的脚本字符串
   * @returns 解析后的探针结果
   */
  private async runProbe<T>(
    executeJs: ExecuteJsFn,
    script: string,
  ): Promise<T> {
    const raw = await executeJs(script);
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return value as T;
  }
}
