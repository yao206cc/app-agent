import fs from 'node:fs';
import path from 'node:path';

import type { PageDescription } from '../types.js';
import type { AppiumDriver, CurrentAppInfo } from '../driver/appium.js';
import type { WebViewController } from '../driver/webview.js';
import type { VisionAnalyzer } from '../llm/vision.js';
import type { DomCleaner } from './dom.js';
import type { JsProbe, ProbeResult, ExecuteJsFn } from './probe.js';
import type { CdpCollector, CdpData } from './cdp.js';
import type { SQLiteDatabase } from '../storage/sqlite.js';
import type { FileSystemStorage } from '../storage/filesystem.js';
import { logger } from '../logger.js';

/**
 * 快照 DOM 数据（WEBVIEW 模式下采集）。
 */
export interface SnapshotDom {
  /** 原始 DOM（可选，可能很大不存） */
  raw?: string;
  /** 清洗后 DOM（可能已截断） */
  cleaned: string;
  /** DOM 结构 hash（基于完整清洗后 DOM 计算） */
  hash: string;
  /** 关键元素文本 */
  keyElements: string[];
  /** 是否截断 */
  truncated: boolean;
}

/**
 * 完整快照结构（三期扩展版）。
 *
 * 在 MVP 版 {@link Snapshot} 基础上增加 WEBVIEW 模式下的 DOM、CDP、JS 探针
 * 采集数据。NATIVE 模式下 dom/cdp/probe 字段为 undefined。
 */
export interface FullSnapshot {
  /** 唯一 ID（step + timestamp 生成） */
  id: string;
  /** 采集时间戳（ms） */
  timestamp: number;
  /** 步骤序号 */
  step: number;
  /** 当前前台应用信息 */
  app: { package: string; activity: string };
  /** 采集上下文：NATIVE 或 WEBVIEW */
  context: 'NATIVE' | 'WEBVIEW';
  /** 截图文件路径 */
  screenshotPath: string;
  /** 视觉模型页面描述 */
  pageDescription?: PageDescription;
  /** 状态指纹 */
  fingerprint: string;
  /** DOM 数据（WEBVIEW 模式下有值） */
  dom?: SnapshotDom;
  /** CDP 采集数据（WEBVIEW 模式下有值） */
  cdp?: CdpData;
  /** JS 探针结果（WEBVIEW 模式下有值） */
  probe?: ProbeResult;
}

/**
 * 快照聚合采集器。
 *
 * 整合 Appium 驱动、视觉模型、DOM 清洗、CDP 采集、JS 探针等多通道数据源，
 * 一次性采集并组装为完整快照 {@link FullSnapshot}，支持持久化到文件系统与
 * SQLite 索引。
 *
 * 采集流程：
 * 1. 截图（AppiumDriver.screenshot）
 * 2. 获取当前 app 信息（AppiumDriver.getCurrentApp）
 * 3. 视觉理解（VisionAnalyzer.describe）
 * 4. 生成指纹（fingerprint 函数）
 * 5. 保存截图到文件系统
 * 6. 检测 WebView 上下文
 * 7. 若在 WebView：切换 → DOM 清洗 → CDP 采集 → JS 探针 → 切回 Native
 * 8. 组装 FullSnapshot 返回
 *
 * 单项采集失败不中断整体流程，对应字段留 undefined。
 */
export class SnapshotCollector {
  /**
   * @param appiumDriver      Appium 设备驱动
   * @param webviewController WebView 上下文控制器
   * @param visionAnalyzer    视觉模型页面分析器
   * @param domCleaner        DOM 清洗工具
   * @param jsProbe           JS 探针注入器
   * @param cdpCollector      CDP 数据采集器
   * @param fingerprintFn     状态指纹生成函数
   * @param fsStorage         文件系统存储层
   */
  constructor(
    private readonly appiumDriver: AppiumDriver,
    private readonly webviewController: WebViewController,
    private readonly visionAnalyzer: VisionAnalyzer,
    private readonly domCleaner: DomCleaner,
    private readonly jsProbe: JsProbe,
    private readonly cdpCollector: CdpCollector,
    private readonly fingerprintFn: (pageDesc: PageDescription) => string,
    private readonly fsStorage: FileSystemStorage,
  ) {}

  /**
   * 一次性采集所有通道数据，组装为完整快照。
   *
   * 采集顺序：截图 → app 信息 → 视觉理解 → 指纹 → 保存截图 → WebView 检测 →
   * （WebView 模式）DOM/CDP/探针采集 → 组装返回。
   *
   * 单项采集失败不中断：捕获异常后该字段留 undefined，整体快照仍返回。
   *
   * @param step 当前步骤序号
   * @returns 完整快照
   */
  async collect(step: number): Promise<FullSnapshot> {
    const timestamp = Date.now();
    const id = this.buildSnapshotId(step, timestamp);

    // 1. 截图
    let screenshot: Buffer | undefined;
    try {
      screenshot = await this.appiumDriver.screenshot();
    } catch (err) {
      logger.error({ err, step }, '截图失败');
    }

    // 2. 获取当前 app 信息
    let appInfo: CurrentAppInfo = { package: '', activity: '' };
    try {
      appInfo = await this.appiumDriver.getCurrentApp();
    } catch (err) {
      logger.error({ err, step }, '获取当前 app 信息失败');
    }

    // 3. 视觉理解
    let pageDescription: PageDescription | undefined;
    if (screenshot) {
      try {
        pageDescription = await this.visionAnalyzer.describe(screenshot);
      } catch (err) {
        logger.error({ err, step }, '视觉理解失败');
      }
    }

    // 4. 生成指纹
    let fp = '';
    if (pageDescription) {
      fp = this.fingerprintFn(pageDescription);
    }

    // 5. 保存截图到文件系统
    let screenshotPath = '';
    if (screenshot) {
      try {
        screenshotPath = this.fsStorage.saveScreenshot(screenshot, step);
      } catch (err) {
        logger.error({ err, step }, '保存截图失败');
      }
    }

    // 6. 检测是否在 WebView
    let hasWebView = false;
    try {
      hasWebView = await this.webviewController.hasWebViewContext();
    } catch (err) {
      logger.warn({ err, step }, '检测 WebView 失败');
    }

    // 7. WebView 数据采集
    let dom: SnapshotDom | undefined;
    let cdp: CdpData | undefined;
    let probe: ProbeResult | undefined;
    if (hasWebView) {
      const result = await this.collectWebViewData(step);
      dom = result.dom;
      cdp = result.cdp;
      probe = result.probe;
    }

    // 8. 组装 FullSnapshot
    const snapshot: FullSnapshot = {
      id,
      timestamp,
      step,
      app: { package: appInfo.package, activity: appInfo.activity },
      context: hasWebView ? 'WEBVIEW' : 'NATIVE',
      screenshotPath,
      pageDescription,
      fingerprint: fp,
      dom,
      cdp,
      probe,
    };

    logger.info(
      {
        step,
        snapshotId: id,
        context: snapshot.context,
        hasDom: !!dom,
        hasCdp: !!cdp,
        hasProbe: !!probe,
      },
      '快照采集完成',
    );

    return snapshot;
  }

  /**
   * 采集 WebView 模式下的 DOM、CDP、JS 探针数据。
   *
   * 切换到 WebView context 后依次采集，单项失败不影响其他项。采集完成后
   * 无论成功与否均尝试切回 Native context（在 finally 块中执行）。
   *
   * @param step 当前步骤序号（仅用于日志）
   * @returns `{ dom, cdp, probe }`，各项可能为 undefined
   */
  private async collectWebViewData(step: number): Promise<{
    dom?: SnapshotDom;
    cdp?: CdpData;
    probe?: ProbeResult;
  }> {
    let dom: SnapshotDom | undefined;
    let cdp: CdpData | undefined;
    let probe: ProbeResult | undefined;

    try {
      const switched = await this.webviewController.switchToWebView();
      if (!switched) {
        return { dom, cdp, probe };
      }

      // DOM 采集：通过 execute 获取 outerHTML → clean → hash → extractKeyElements
      try {
        const driver = this.appiumDriver.getDriver();
        const raw = await driver.execute('return document.documentElement.outerHTML');
        const rawDom = typeof raw === 'string' ? raw : '';
        const cleaned = this.domCleaner.clean(rawDom);
        const truncatedDom = this.domCleaner.truncate(cleaned);
        const truncated = truncatedDom !== cleaned;
        dom = {
          cleaned: truncatedDom,
          hash: this.domCleaner.hash(cleaned),
          keyElements: this.domCleaner.extractKeyElements(cleaned),
          truncated,
        };
      } catch (err) {
        logger.warn({ err, step }, 'DOM 采集失败');
      }

      // CDP 采集
      try {
        cdp = await this.cdpCollector.collectAll();
      } catch (err) {
        logger.warn({ err, step }, 'CDP 采集失败');
      }

      // JS 探针采集
      try {
        const executeJs = await this.getExecuteJsFn();
        probe = await this.jsProbe.probeAll(executeJs);
      } catch (err) {
        logger.warn({ err, step }, 'JS 探针采集失败');
      }
    } catch (err) {
      logger.warn({ err, step }, 'WebView 数据采集失败');
    } finally {
      // 切回 Native context
      try {
        await this.webviewController.switchToNative();
      } catch (err) {
        logger.warn({ err, step }, '切回 Native 失败');
      }
    }

    return { dom, cdp, probe };
  }

  /**
   * 构造 JS 执行函数，供 JsProbe 注入脚本执行。
   *
   * 内部调用 {@link CdpCollector.evaluate}（基于 CDP Runtime.evaluate），
   * 将其封装为 {@link ExecuteJsFn} 签名。
   *
   * @returns JS 执行函数
   */
  private async getExecuteJsFn(): Promise<ExecuteJsFn> {
    return (script: string) => this.cdpCollector.evaluate(script);
  }

  /**
   * 将完整快照持久化到文件系统与 SQLite 索引。
   *
   * - 完整快照 JSON 存文件系统（fsStorage.saveSnapshotData）
   * - 元数据存 SQLite（db.saveSnapshot）— FullSnapshot 结构兼容 Snapshot
   * - 若有 dom/cdp/probe，额外存为 dom.html / cdp.json / probe.json
   *
   * 截图已在 {@link collect} 中保存，此处不重复保存。
   *
   * @param snapshot 完整快照
   * @param db       SQLite 数据库实例
   */
  async save(snapshot: FullSnapshot, db: SQLiteDatabase): Promise<void> {
    // 完整快照 JSON 存文件系统
    this.fsStorage.saveSnapshotData(snapshot, snapshot.step);

    // 额外存 dom/cdp/probe 到快照目录
    const dir = this.fsStorage.getSnapshotDir(snapshot.step);
    this.fsStorage.ensureDir(dir);

    if (snapshot.dom) {
      fs.writeFileSync(path.join(dir, 'dom.html'), snapshot.dom.cleaned);
    }
    if (snapshot.cdp) {
      fs.writeFileSync(
        path.join(dir, 'cdp.json'),
        JSON.stringify(snapshot.cdp, null, 2),
      );
    }
    if (snapshot.probe) {
      fs.writeFileSync(
        path.join(dir, 'probe.json'),
        JSON.stringify(snapshot.probe, null, 2),
      );
    }

    // 元数据存 SQLite（FullSnapshot 结构兼容 Snapshot，可直接传入）
    db.saveSnapshot(snapshot);

    logger.debug(
      {
        snapshotId: snapshot.id,
        step: snapshot.step,
        hasDom: !!snapshot.dom,
        hasCdp: !!snapshot.cdp,
        hasProbe: !!snapshot.probe,
      },
      '快照已持久化',
    );
  }

  /**
   * 生成快照唯一 ID。
   *
   * @param step      当前步骤序号
   * @param timestamp 时间戳
   * @returns 形如 `snap_000_<timestamp>` 的 ID
   */
  private buildSnapshotId(step: number, timestamp: number): string {
    return `snap_${String(step).padStart(3, '0')}_${timestamp}`;
  }
}
