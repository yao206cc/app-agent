/**
 * 探索路径契约（docs/05 §2.7 / §3.7，阶段 6）。
 *
 * 为什么放在 contracts：决策日志与页面清单都是**落盘产物**，
 * 生产者是 explore、写入方是 store、重放读取方是 cli，三方只能共享契约。
 */
import type { PlannedAction } from './action.js';

/** 候选动作：模型只产候选，chosen 由确定性校验挑出来（docs/07 准则 1）。 */
export interface ExploreCandidate {
  /** 只允许 tapText / tap / key / scroll 四种（白名单，见 docs/05 §3.7） */
  action: PlannedAction;
  /** 模型给的分（0~1）：只用于排序，不作为结论 */
  score: number;
  /** 模型给的理由，写进决策日志便于复核 */
  reason?: string;
}

/** 一次探索决策，落盘为 data/runs/<runId>/decision-<step>.json。 */
export interface ExploreDecision {
  stepIndex: number;
  /** 决策时看到的页面指纹；重放时用它校验「还是同一个页面吗」 */
  pageSignature: string;
  candidates: ExploreCandidate[];
  /** 确定性校验后真正执行的那个（一定在 candidates 里） */
  chosen: PlannedAction;
  reason: string;
  /** 模型名；replay 时为 'replay' */
  model: string;
  promptHash: string;
  /** 本次调用的 token 总量；拿不到就不写（不填 0 冒充） */
  tokens?: number;
  /**
   * 重放时才有：当前页面指纹与 `pageSignature` 不一致，但记录的动作仍可执行。
   * 首页推荐流 / 角标每次冷启动都在变，硬比指纹等于永远不能重放（docs/05 §3.7）。
   */
  pageMismatch?: boolean;
  /**
   * 这次决策发生在受控出界期间（系统相册 / 选择器）。
   * 落盘为 off-app-<step>.json：重放只读 decision-*.json，所以出界步骤在重放时被跳过（docs/05 §3.7）。
   */
  offApp?: boolean;
}

/** 页面清单条目：一次探索跑完，每个页面指纹一条。 */
export interface ExplorePageRecord {
  signature: string;
  /** 第一次见到的步号 */
  firstSeenStep: number;
  visits: number;
  /** 页面标题（顶部区域第一段文案，纯启发式，只做标签） */
  title?: string;
  /** 可点击元素数量 */
  clickableCount: number;
  /** 命中的错误文案（PAGE_ERROR_PATTERNS） */
  errorTexts: string[];
  /** 首次见到的证据路径 */
  screenshotPath?: string;
}

/** 非预期问题：验收③「能发现至少 1 个非预期问题」的载体。 */
export interface ExploreAnomaly {
  /** left-app = 动作把 App 切到后台（相机 / 相册 / 浏览器…），已自动回退（docs/05 §3.7 出界守卫） */
  kind: 'error-text' | 'no-change' | 'unstable' | 'left-app';
  stepIndex: number;
  detail: string;
}

export interface ExploreInventory {
  runId: string;
  pages: ExplorePageRecord[];
  anomalies: ExploreAnomaly[];
}

/** 探索收尾原因：写进 run.json，说明「为什么停」。 */
export interface ExploreSummary {
  /** 受控出界累计步数；没出界就不写（不填 0 冒充） */
  offAppSteps?: number;
  /** 受控出界次数；没出界就不写 */
  excursions?: number;
  stopReason: 'max-steps' | 'max-model-calls' | 'exhausted' | 'replay-done';
  steps: number;
  modelCalls: number;
  /** 重放来源 runId；正常跑不存在 */
  replayedFrom?: string;
}
