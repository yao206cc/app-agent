import { logger } from './logger.js';
import type { Config } from './config.js';
import type { AppiumDriver } from './driver/appium.js';
import type { VisionAnalyzer } from './llm/vision.js';
import {
  generateCandidates,
  type DecideContext,
  type ReasoningEngine,
} from './llm/reasoning.js';
import { fingerprint, type StateStore } from './memory/state-store.js';
import type { HistoryStore } from './memory/history.js';
import type { PageHistoryStore } from './memory/page-history.js';
import type { SQLiteDatabase } from './storage/sqlite.js';
import type { FileSystemStorage } from './storage/filesystem.js';
import type { SnapshotCollector, FullSnapshot } from './collector/snapshot.js';
import type {
  CandidateAction,
  HistoryEntry,
  PageDescription,
  Snapshot,
} from './types.js';

/**
 * Explorer 依赖集合。
 *
 * 由入口（index.ts）负责创建所有依赖实例并注入 Explorer，
 * 便于单元测试与资源清理（driver / db 由调用方持有引用以便优雅退出）。
 *
 * 三期扩展字段（snapshotCollector / pageHistoryStore）为可选：
 * - 提供时启用三期信息收集能力（WebView DOM/CDP/探针 + 时序记忆）
 * - 未提供时回退到 MVP 行为（仅截图 + 视觉理解）
 */
export interface ExplorerDeps {
  /** Appium 设备控制层 */
  driver: AppiumDriver;
  /** 视觉模型页面分析器 */
  visionAnalyzer: VisionAnalyzer;
  /** DeepSeek 决策引擎 */
  reasoningEngine: ReasoningEngine;
  /** 状态指纹存储（去重 + 重复计数） */
  stateStore: StateStore;
  /** 动作历史存储 */
  historyStore: HistoryStore;
  /** SQLite 持久化层 */
  db: SQLiteDatabase;
  /** 文件系统存储层（截图 / 快照 JSON） */
  fsStorage: FileSystemStorage;
  /** 快照聚合采集器（三期，可选）。提供后使用多通道采集替代 MVP 手动快照 */
  snapshotCollector?: SnapshotCollector;
  /** 时序记忆存储（三期，可选）。提供后将每步快照归档到时序历史 */
  pageHistoryStore?: PageHistoryStore;
}

/** `wait` 动作的等待时长（毫秒）。 */
const WAIT_DURATION_MS = 1_000;
/** 传给决策引擎的最近历史摘要步数。 */
const RECENT_HISTORY_STEPS = 5;
/** 终止探索的连续动作失败阈值。 */
const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * 移动 app 自主探索主循环。
 *
 * 整合 driver / vision / reasoning / memory / storage 各模块，
 * 按「截图 → 视觉理解 → 去重 → 决策 → 执行 → 记录」循环探索 app。
 *
 * 典型用法：
 * ```ts
 * const explorer = new Explorer(config, deps);
 * await explorer.run();
 * ```
 */
export class Explorer {
  /**
   * @param config 全局配置
   * @param deps   已初始化的各模块依赖
   */
  constructor(
    private readonly config: Config,
    private readonly deps: ExplorerDeps,
  ) {}

  /**
   * 运行探索主循环。
   *
   * 循环步骤：
   * 1. 截图
   * 2. 视觉理解（生成 PageDescription）
   * 3. 生成状态指纹
   * 4. 存储快照（截图 + JSON 入文件系统，元数据入 SQLite）
   * 5. 去重检查（已访问则重复计数，超阈值强制 back）
   * 6. 生成候选动作
   * 7. DeepSeek 决策
   * 8. 执行动作（失败时 back + 恢复，连续 3 次失败终止）
   * 9. 记录历史
   * 10. 记录日志
   * 11. 更新深度（tap +1 / back -1）
   * 12. 步数自增
   * 13. 打印步骤日志
   *
   * 步数达到 maxSteps 或连续失败达阈值时退出。
   */
  async run(): Promise<void> {
    const { maxSteps, maxDepth } = this.config.explore;
    let step = 0;
    let depth = 0;
    let consecutiveFailures = 0;

    logger.info({ maxSteps, maxDepth }, '探索开始');

    while (step < maxSteps) {
      // 1-4. 快照采集：三期使用 SnapshotCollector 多通道采集，MVP 回退手动采集
      let pageDesc: PageDescription;
      let fp: string;
      let snapshotId: string;

      if (this.deps.snapshotCollector) {
        // 三期：SnapshotCollector 一次性采集截图+视觉+DOM+CDP+探针
        const fullSnapshot = await this.deps.snapshotCollector.collect(step);
        await this.deps.snapshotCollector.save(fullSnapshot, this.deps.db);

        pageDesc = fullSnapshot.pageDescription!;
        fp = fullSnapshot.fingerprint;
        snapshotId = fullSnapshot.id;

        // 时序记忆归档（三期 Task 25）
        if (this.deps.pageHistoryStore && pageDesc) {
          this.archiveToHistory(fullSnapshot);
        }
      } else {
        // MVP：手动采集截图 + 视觉理解
        const screenshot = await this.deps.driver.screenshot();
        pageDesc = await this.deps.visionAnalyzer.describe(screenshot);
        fp = fingerprint(pageDesc);

        const appInfo = await this.deps.driver.getCurrentApp();
        const screenshotPath = this.deps.fsStorage.saveScreenshot(
          screenshot,
          step,
        );
        snapshotId = this.buildSnapshotId(step);
        const snapshot: Snapshot = {
          id: snapshotId,
          timestamp: Date.now(),
          step,
          app: { package: appInfo.package, activity: appInfo.activity },
          context: 'NATIVE',
          screenshotPath,
          pageDescription: pageDesc,
          fingerprint: fp,
        };
        this.deps.fsStorage.saveSnapshotData(snapshot, step);
        this.deps.db.saveSnapshot(snapshot);
      }

      // 5. 去重检查
      if (this.deps.stateStore.isVisited(fp)) {
        this.deps.stateStore.incrementRepeat();
        logger.warn(
          {
            step: step + 1,
            fingerprint: fp,
            repeatCount: this.deps.stateStore.getRepeatCount(),
          },
          '页面已访问过，重复计数 +1',
        );

        if (this.deps.stateStore.shouldForceBack()) {
          logger.info(
            { step: step + 1, depth },
            '连续重复达到阈值，强制 back',
          );
          await this.deps.driver.back();
          this.deps.stateStore.resetRepeat();
          depth = Math.max(0, depth - 1);
        }

        step++;
        continue;
      }

      this.deps.stateStore.markVisited(fp);
      this.deps.stateStore.resetRepeat();

      // 6. 生成候选动作
      const candidates = generateCandidates(pageDesc);

      // 7. DeepSeek 决策
      const recentHistory =
        this.deps.historyStore.getRecentSummary(RECENT_HISTORY_STEPS);
      const context: DecideContext = {
        pageDesc,
        candidates,
        recentHistory,
        visitedCount: this.deps.stateStore.getVisitedCount(),
        step: step + 1,
        maxSteps,
        depth,
        maxDepth,
      };
      const decision = await this.deps.reasoningEngine.decide(context);

      // 8. 执行动作（异常恢复）
      try {
        await this.executeAction(decision.action);
        consecutiveFailures = 0;
      } catch (err) {
        consecutiveFailures++;
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.error(
          {
            step: step + 1,
            err,
            consecutiveFailures,
            action: decision.action.action,
          },
          '动作执行失败',
        );
        this.deps.db.saveLog(
          step + 1,
          snapshotId,
          `error: ${decision.action.action}`,
          `动作执行失败: ${errMsg}`,
        );

        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          throw new Error(
            `连续 ${MAX_CONSECUTIVE_FAILURES} 次动作执行失败，终止探索`,
          );
        }

        // 恢复：back + depth--
        try {
          await this.deps.driver.back();
        } catch (backErr) {
          logger.error({ step: step + 1, err: backErr }, '恢复 back 也失败');
        }
        depth = Math.max(0, depth - 1);
        step++;
        continue;
      }

      // 9. 记录历史
      const entry: HistoryEntry = {
        step: step + 1,
        pageDesc,
        action: decision.action,
        reasoning: decision.reasoning,
        timestamp: Date.now(),
      };
      this.deps.historyStore.add(entry);

      // 10. 记录日志
      this.deps.db.saveLog(
        step + 1,
        snapshotId,
        decision.action.action,
        decision.reasoning,
      );

      // 11. 更新深度（tap +1 / back -1）
      if (decision.action.action === 'tap') {
        depth++;
      } else if (decision.action.action === 'back') {
        depth = Math.max(0, depth - 1);
      }

      // 12-13. 打印步骤日志 + step++
      logger.info(
        {
          step: step + 1,
          pageType: pageDesc.page_type,
          action: decision.action.action,
          target: decision.action.target,
          reasoning: decision.reasoning,
          curiosityScore: decision.curiosity_score,
          depth,
          visitedCount: this.deps.stateStore.getVisitedCount(),
        },
        '探索步骤完成',
      );
      step++;
    }

    logger.info(
      {
        totalSteps: step,
        visitedCount: this.deps.stateStore.getVisitedCount(),
      },
      '探索结束',
    );
  }

  /**
   * 执行决策动作。
   *
   * 动作映射：
   * - `tap`    从 bbox 取中心坐标 (x + w/2, y + h/2)，调 driver.tap()
   * - `swipe`  从 direction 调 driver.swipe()
   * - `back`   调 driver.back()
   * - `wait`   等待 1 秒
   * - `input`  MVP 阶段跳过，仅记录日志
   *
   * @param action 决策选出的候选动作
   * @throws 动作缺少必要字段或 driver 调用失败时抛出
   */
  private async executeAction(action: CandidateAction): Promise<void> {
    switch (action.action) {
      case 'tap': {
        if (!action.bbox) {
          throw new Error('tap 动作缺少 bbox');
        }
        const [x, y, w, h] = action.bbox;
        const centerX = Math.round(x + w / 2);
        const centerY = Math.round(y + h / 2);
        await this.deps.driver.tap(centerX, centerY);
        break;
      }
      case 'swipe': {
        if (!action.direction) {
          throw new Error('swipe 动作缺少 direction');
        }
        await this.deps.driver.swipe(action.direction);
        break;
      }
      case 'back': {
        await this.deps.driver.back();
        break;
      }
      case 'wait': {
        await this.sleep(WAIT_DURATION_MS);
        break;
      }
      case 'input': {
        logger.info(
          { action: 'input', target: action.target },
          'input 动作暂未实现，跳过（MVP 阶段）',
        );
        break;
      }
      default: {
        const exhaustive: never = action.action;
        throw new Error(`不支持的动作类型: ${String(exhaustive)}`);
      }
    }
  }

  /**
   * 将完整快照归档到时序记忆（三期 Task 25）。
   *
   * 提取关键元素值（价格/库存/销量）、DOM hash，连同截图路径与页面描述
   * 追加到 PageHistoryStore 中对应指纹的历史列表。
   *
   * @param fullSnapshot 三期完整快照
   */
  private archiveToHistory(fullSnapshot: FullSnapshot): void {
    if (!this.deps.pageHistoryStore || !fullSnapshot.pageDescription) {
      return;
    }
    const pageDesc = fullSnapshot.pageDescription;
    const keyValues =
      this.deps.pageHistoryStore.extractKeyValues(pageDesc);
    this.deps.pageHistoryStore.addSnapshot(fullSnapshot.fingerprint, pageDesc.page_type, {
      timestamp: fullSnapshot.timestamp,
      step: fullSnapshot.step,
      key_values: keyValues,
      dom_hash: fullSnapshot.dom?.hash ?? '',
      screenshot_path: fullSnapshot.screenshotPath,
      page_description: JSON.stringify(pageDesc),
    });
  }

  /**
   * 生成快照唯一 ID。
   *
   * @param step 当前步骤序号（0-based）
   * @returns 形如 `snap_000_<timestamp>` 的 ID
   */
  private buildSnapshotId(step: number): string {
    return `snap_${String(step).padStart(3, '0')}_${Date.now()}`;
  }

  /**
   * 延时工具。
   * @param ms 毫秒数
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
