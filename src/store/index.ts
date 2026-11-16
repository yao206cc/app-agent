/**
 * 证据落盘（docs/05 §4.2 目录布局）。
 *
 * 只存取，不解释：不认识动作含义，也不判断对错（docs/04 §4.1）。
 * 目录形如 data/runs/<runId>/step-001/{screenshot.png,layout.json}。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CoverageReport,
  ExploreDecision,
  ExploreInventory,
  ExploreSummary,
  GoalDecision,
  LayoutNode,
} from '../contracts/index.js';
import { TraceWriter } from './trace.js';

/** 知识库读写也归 store（docs/04 §4.1：记忆 → store）；这里只转出去，调用方不必知道它在哪个文件。 */
export { StateStore, StateSchemaError, parseStateFile } from './states.js';
export type { DataStateEntry, DataStateHow, StateFile } from './states.js';
export { TraceWriter } from './trace.js';
export { MEMORY_FILES, MemoryStore, deadEndKey, goalKey } from './memory.js';
export type {
  MemoryDeadEnd,
  MemoryDeadEndKind,
  MemoryGoal,
  MemoryGoalStep,
  MemoryPage,
  MemorySnapshot,
  MemoryStepResult,
} from './memory.js';

export interface StepArtifacts {
  index: number;
  intent: string;
  screenshotPath: string;
  layoutPath: string | null;
  capturedAt: string;
  /** 取证过程中做的事（如「关闭浮层：…」），人眼复核时能知道画面被动过 */
  notes?: string[];
  /** 取证期间页面仍在变化：证据不自洽，judge 判 blocked（docs/05 §3.3.2） */
  unstable?: boolean;
}

/**
 * 运行前置检查结果（docs/05 §3.6）。
 *
 * 记在 run.json 里而不是塞进 steps：检查没通过时一条定点都没执行，
 * judge 据此把全部定点判 blocked（不是 fail）。
 */
/** 单个检查项的结果（docs/05 §3.6）。 */
export interface PreflightCheckRecord {
  id: string;
  status: 'pass' | 'warn' | 'block' | 'skip';
  /** 命中说明（warn / block）或跳过原因（skip） */
  detail?: string;
}

/** 环境观测证据（docs/05 §3.6）：只记录，不参与 ok 判定。 */
export interface PreflightObservation {
  /** 观测到的环境；识别不出来是 null */
  env: string | null;
  /** 支撑判断的域名；没识别出来是 null */
  host: string | null;
  /** 最近出现过的域名（去重，最多 10 条），供人工复核 */
  hosts: string[];
}

export interface PreflightRecord {
  ok: boolean;
  checkedAt: string;
  /** 场景（point / explore / goal）：同一份检查项按场景组合（docs/05 §3.6） */
  profile: string;
  /** 每个检查项的结果，顺序 = 执行顺序 */
  checks: PreflightCheckRecord[];
  reasons: string[];
  advice: string[];
  /** 非阻断告警（如环境观测不一致）：ok 仍为 true */
  warnings: string[];
  /** 环境观测证据：没观测到就不存在 */
  observed?: PreflightObservation;
}

/**
 * 环境切换记录（docs/05 §3.8）。
 *
 * 记在 run.json 里：同一条定点在不同环境上结论可能不同，证据不带环境就没法复核。
 */
export interface EnvironmentRecord {
  netEnv: string;
  swimlane?: string;
  switchedAt: string;
}

/**
 * 登录会话记录（docs/05 §3.9）。
 *
 * 只记 pin，不记密码：证据要能说明「这轮结论是哪个账号跑出来的」，
 * 但密码一旦落盘就成了新的泄露面（docs/09 R18）。
 */
export interface SessionRecord {
  pin: string;
  netEnv: string;
  loggedInAt: string;
  /** 本次运行环境与上次登录环境不一致时的说明；一致时不存在 */
  mismatch?: string;
}

export interface RunRecord {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'completed' | 'failed';
  device: string;
  bundleName: string;
  steps: StepArtifacts[];
  /**
   * 因数据态构造不了而没跑的定点（docs/05 §3.5）。
   * 记在这里而不是塞进 steps：这些定点**一步都没执行**，judge 据此判 blocked 而不是 fail。
   */
  stateBlocks?: StateBlock[];
  /** 运行前置检查（docs/05 §3.6）：ok=false 时 judge 把全部定点判 blocked */
  preflight?: PreflightRecord;
  /** 环境切换（docs/05 §3.8）：没带 --env 时不存在，表示「没换过环境」 */
  environment?: EnvironmentRecord;
  /** 登录会话（docs/05 §3.9）：没有会话文件时不存在，表示「不知道是哪个账号」 */
  session?: SessionRecord;
  /** 探索收尾（docs/05 §3.7）：定点路径不存在，表示「这轮不是探索」 */
  explore?: ExploreSummary;
}

export interface StateBlock {
  pointId: string;
  stateId: string;
  reason: string;
  at: string;
}

export interface CreateRunInput {
  device: string;
  bundleName: string;
}

export interface SaveStepInput {
  index: number;
  intent: string;
  screenshot: Buffer;
  layout: LayoutNode | null;
  notes?: string[];
  unstable?: boolean;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

function buildRunId(now: Date): string {
  const date = String(now.getFullYear()) + pad(now.getMonth() + 1, 2) + pad(now.getDate(), 2);
  const time = pad(now.getHours(), 2) + pad(now.getMinutes(), 2) + pad(now.getSeconds(), 2);
  return 'run-' + date + '-' + time + '-' + pad(now.getMilliseconds(), 3);
}

/** 证据目录命名：step-001（三位补零，docs/07 §四）。 */
export function stepDirName(index: number): string {
  return 'step-' + pad(index, 3);
}

export class FileStore {
  private readonly runsDir: string;

  constructor(runsDir: string) {
    this.runsDir = runsDir;
  }

  async createRun(input: CreateRunInput): Promise<RunRecord> {
    const now = new Date();
    const record: RunRecord = {
      runId: buildRunId(now),
      startedAt: now.toISOString(),
      status: 'running',
      device: input.device,
      bundleName: input.bundleName,
      steps: [],
    };
    await mkdir(join(this.runsDir, record.runId), { recursive: true });
    await this.writeRun(record);
    return record;
  }

  /** 运行日志出口（docs/05 §3.10）：`data/runs/<runId>/trace.jsonl`，只追加。 */
  createTrace(run: RunRecord): TraceWriter {
    return new TraceWriter(join(this.runsDir, run.runId, 'trace.jsonl'));
  }

  async saveStep(run: RunRecord, input: SaveStepInput): Promise<StepArtifacts> {
    const dir = join(this.runsDir, run.runId, stepDirName(input.index));
    await mkdir(dir, { recursive: true });

    const screenshotPath = join(dir, 'screenshot.png');
    await writeFile(screenshotPath, input.screenshot);

    let layoutPath: string | null = null;
    if (input.layout !== null) {
      layoutPath = join(dir, 'layout.json');
      await writeFile(layoutPath, JSON.stringify(input.layout, null, 2), 'utf8');
    }

    const artifacts: StepArtifacts = {
      index: input.index,
      intent: input.intent,
      screenshotPath,
      layoutPath,
      capturedAt: new Date().toISOString(),
    };
    if (input.notes !== undefined && input.notes.length > 0) artifacts.notes = input.notes;
    if (input.unstable === true) artifacts.unstable = true;
    run.steps.push(artifacts);
    await this.writeRun(run);
    return artifacts;
  }

  async finish(run: RunRecord, status: 'completed' | 'failed'): Promise<void> {
    run.status = status;
    run.finishedAt = new Date().toISOString();
    await this.writeRun(run);
  }

  /** 记一条「定点因数据态没跑」。不改变 run 状态：没跑到不等于跑失败。 */
  async blockState(run: RunRecord, input: { pointId: string; stateId: string; reason: string }): Promise<void> {
    const blocks = run.stateBlocks ?? [];
    blocks.push({ ...input, at: new Date().toISOString() });
    run.stateBlocks = blocks;
    await this.writeRun(run);
  }

  /** 记一次前置检查结果。不改变 run 状态：没跑不等于跑失败。 */
  async setPreflight(run: RunRecord, result: PreflightRecord): Promise<void> {
    run.preflight = result;
    await this.writeRun(run);
  }

  /** 记一次环境切换。同样不改变 run 状态：换环境是准备动作，不是结论。 */
  async setEnvironment(run: RunRecord, record: EnvironmentRecord): Promise<void> {
    run.environment = record;
    await this.writeRun(run);
  }

  /** 记一次登录会话。同样不改变 run 状态：登录是准备动作，不是结论。 */
  async setSession(run: RunRecord, record: SessionRecord): Promise<void> {
    run.session = record;
    await this.writeRun(run);
  }

  /** 记一次探索决策：`decision-<step>.json`，重放时按步号读回来（docs/05 §3.7）。 */
  async saveDecision(run: RunRecord, decision: ExploreDecision): Promise<string> {
    const path = join(this.runsDir, run.runId, 'decision-' + pad(decision.stepIndex, 3) + '.json');
    await writeFile(path, JSON.stringify(decision, null, 2), 'utf8');
    return path;
  }

  /**
   * 记一次受控出界的决策：`off-app-<step>.json`（docs/05 §3.7）。
   * 单独一个前缀：重放只读 `decision-*.json`，出界步骤因此被跳过，不会把系统页面的动作套回 App。
   */
  async saveOffAppDecision(run: RunRecord, decision: ExploreDecision): Promise<string> {
    const path = join(this.runsDir, run.runId, 'off-app-' + pad(decision.stepIndex, 3) + '.json');
    await writeFile(path, JSON.stringify(decision, null, 2), 'utf8');
    return path;
  }

  /** 记一次目标驱动决策：`goal-decision-<step>.json`（docs/05 §3.12）。 */
  async saveGoalDecision(run: RunRecord, decision: GoalDecision): Promise<string> {
    const path = join(this.runsDir, run.runId, 'goal-decision-' + pad(decision.stepIndex, 3) + '.json');
    await writeFile(path, JSON.stringify(decision, null, 2), 'utf8');
    return path;
  }

  /** 记覆盖结论：`coverage.json`（docs/05 §3.12）。 */
  async saveCoverage(run: RunRecord, report: CoverageReport): Promise<string> {
    const path = join(this.runsDir, run.runId, 'coverage.json');
    await writeFile(path, JSON.stringify(report, null, 2), 'utf8');
    return path;
  }

  /** 记页面清单与异常：`pages.json`（docs/05 §2.7）。 */
  async saveInventory(run: RunRecord, inventory: ExploreInventory): Promise<string> {
    const path = join(this.runsDir, run.runId, 'pages.json');
    await writeFile(path, JSON.stringify(inventory, null, 2), 'utf8');
    return path;
  }

  /** 记探索收尾原因。同样不改变 run 状态：停在哪一步不是结论。 */
  async setExplore(run: RunRecord, summary: ExploreSummary): Promise<void> {
    run.explore = summary;
    await this.writeRun(run);
  }

  private async writeRun(run: RunRecord): Promise<void> {
    await writeFile(
      join(this.runsDir, run.runId, 'run.json'),
      JSON.stringify(run, null, 2),
      'utf8',
    );
  }
}
