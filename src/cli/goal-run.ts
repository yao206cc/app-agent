/**
 * 单个目标的探索循环（docs/05 §3.12，阶段 7）。
 *
 * 顺序固定：观测 → 判据复核（便宜的先判）→ 记忆重放 → 模型决策 → 确定性执行 → 再观测。
 * 模型只产候选（elementIndex / key / scroll / goalReached），结论一律由 judge 复核。
 *
 * 本文件在 cli 层：它要同时碰 device、store、judge、explore，只有应用层允许（docs/04 §4.1）。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CoverageScope,
  CoverageVerdict,
  GoalDecision,
  GoalSpec,
  PlannedAction,
  TraceSink,
} from '../contracts/index.js';
import type { DevicePort } from '../device/port.js';
import {
  actionKeyOf,
  decideGoalStep,
  NoCandidateError,
  type ExploreHistoryEntry,
  type ExploreObservation,
  type GoalDecider,
} from '../explore/index.js';
import { judgeGoal, withAnchorUniqueness, type PageTexts } from '../judge/coverage.js';
import { pageErrorHit, type Observation, type VisionJudge } from '../judge/index.js';
import { logger } from '../logger/index.js';
import { flatten, signatureOf } from '../perception/index.js';
import { describeAction, planAction } from '../plan/index.js';
import { runSteps } from '../runner/index.js';
import {
  deadEndKey,
  goalKey,
  type FileStore,
  type MemoryDeadEndKind,
  type MemoryGoalStep,
  type MemorySnapshot,
  type RunRecord,
  type StepArtifacts,
  type TraceWriter,
} from '../store/index.js';
import { parseAction } from '../target/index.js';

/** 目标动作的 intent 前缀：证据目录里一眼看出这是目标探索，不是定点断言。 */
const INTENT_PREFIX = '目标：';
/** 本页没有新动作时的离开方式（与好奇心探索一致）。 */
const BACK_ACTION: PlannedAction = { type: 'key', code: 'back' };
/** 页面标题最多取多少字：只做标签，不做断言。 */
const TITLE_MAX_CHARS = 20;
/** 记忆里保留的模型理由上限：够看懂「为什么走这步」，又不让 goals.json 膨胀。 */
const WHY_MAX_CHARS = 200;
/** 标题必须像人话：至少含一个字母 / 数字 / 汉字（过滤图标字形、零宽字符）。 */
const TITLE_VISIBLE = /[\p{L}\p{N}]/u;
/** 文件名不是标题：H5 页面偶尔把图片名当文案吐出来。 */
const TITLE_NOISE = /\.(png|jpe?g|webp|gif|svg)$/i;
/** 搜索范围里最多记多少个入口：报告要能读，不是流水账。 */
const SCOPE_ACTION_LIMIT = 20;
/** 单个目标允许的模型调用失败次数：一次空内容 / 超时不该把整条目标判死。 */
const MODEL_ERROR_LIMIT = 2;
/** 同一页同一方向最多滚几次：滚动是翻页，不是重复点同一个按钮；到上限才挡。 */
const SCROLL_REPEAT_LIMIT = 3;
/** 连续几次滚动页面指纹不变就认为到底：再滚只是浪费步数。 */
const SCROLL_NO_PROGRESS_LIMIT = 2;
/** 滚动期间滚回见过的页面几次就认为在来回打转：换方向不等于有进展。 */
const SCROLL_REVISIT_LIMIT = 2;

export interface GoalRunDeps {
  device: DevicePort;
  store: FileStore;
  run: RunRecord;
  /** 被测应用包名：探索期间前台变了就判 blocked（目标模式不走出界子流程） */
  bundleName: string;
  decider: GoalDecider;
  vision?: VisionJudge;
  trace: TraceWriter;
  onEvent: TraceSink;
  overlay: { dismissTexts: string[]; keepTexts: string[] };
  errorPatterns: string[];
  maxSteps: number;
  maxModelCalls: number;
  /** 出界 / 错误页自恢复次数：用完才判 blocked（docs/05 §3.12） */
  maxRecoveries: number;
  /** 冷启动被测 App：恢复用，由 cli 注入（本文件不认识 AppConfig） */
  relaunch: () => Promise<void>;
  pagesDir: string;
  /** 跨轮记忆：只影响先试哪条路，不改判据 */
  snapshot: MemorySnapshot;
  /** 当前步号回调：让 LLM 日志能标出「这次请求属于第几步」 */
  onStep?: (step: number) => void;
}

export interface GoalDeadEnd {
  key: string;
  pageSignature: string;
  actionKey: string;
  kind: MemoryDeadEndKind;
  reason: string;
}

export interface GoalRunResult {
  verdict: CoverageVerdict;
  steps: number;
  modelCalls: number;
  /** 达成时的成功路径（写进 goals.json） */
  path: MemoryGoalStep[];
  deadEnds: GoalDeadEnd[];
  pages: number;
}

type ExecutedStep =
  | { ok: true; next: ExploreObservation; artifacts: StepArtifacts; screenshot?: Buffer }
  | { ok: false; error: string };

/** 取证产物 + 截图字节：visual 断言要字节，不给就只能判 uncertain。 */
interface PageEvidence {
  screenshotPath: string;
  layoutPath: string | null;
  screenshot?: Buffer;
}

async function observe(device: DevicePort): Promise<ExploreObservation> {
  const layout = await device.layout();
  const observation: ExploreObservation = { signature: signatureOf(layout), layout };
  const title = titleOf(layout);
  if (title !== undefined) observation.title = title;
  return observation;
}

function triedSetOf(map: Map<string, Set<string>>, signature: string): Set<string> {
  const existing = map.get(signature);
  if (existing !== undefined) return existing;
  const created = new Set<string>();
  map.set(signature, created);
  return created;
}

/** 页面标题：顶部区域第一段非空文案，纯启发式，只做标签。 */
function titleOf(layout: ExploreObservation['layout']): string | undefined {
  if (layout === null) return undefined;
  const limit = layout.bounds.top + (layout.bounds.bottom - layout.bounds.top) * 0.25;
  for (const node of flatten(layout)) {
    const text = node.text?.trim();
    if (text === undefined || text === '') continue;
    if (!TITLE_VISIBLE.test(text)) continue;
    if (TITLE_NOISE.test(text)) continue;
    if (node.bounds.top > limit) continue;
    return text.length > TITLE_MAX_CHARS ? text.slice(0, TITLE_MAX_CHARS) : text;
  }
  return undefined;
}

/** 控制台用的页面标签：有标题用标题，没有就用指纹前 8 位（不编造标题）。 */
function pageLabel(observation: ExploreObservation): string {
  return observation.title ?? observation.signature.slice(0, 8);
}

function recordPage(
  snapshot: MemorySnapshot,
  observation: ExploreObservation,
  entryAction?: string,
): void {
  const existing = snapshot.pages[observation.signature];
  if (existing !== undefined) {
    existing.visits += 1;
    return;
  }
  const page: MemorySnapshot['pages'][string] = {
    firstSeenAt: new Date().toISOString(),
    visits: 1,
  };
  const title = titleOf(observation.layout);
  if (title !== undefined) page.title = title;
  if (entryAction !== undefined) page.entryAction = entryAction;
  snapshot.pages[observation.signature] = page;
}

/** 落盘起点页证据：judge 要截图 + 布局树两条路径，缺一条证据就不完整。 */
async function capturePageEvidence(
  device: DevicePort,
  pagesDir: string,
  observation: ExploreObservation,
): Promise<PageEvidence> {
  await mkdir(pagesDir, { recursive: true });
  const screenshotPath = join(pagesDir, 'page-' + observation.signature.slice(0, 8) + '.png');
  const screenshot = await device.screenshot();
  await writeFile(screenshotPath, screenshot);
  if (observation.layout === null) return { screenshotPath, layoutPath: null, screenshot };
  const layoutPath = join(pagesDir, 'page-' + observation.signature.slice(0, 8) + '.json');
  await writeFile(layoutPath, JSON.stringify(observation.layout, null, 2), 'utf8');
  return { screenshotPath, layoutPath, screenshot };
}

function observationOf(
  observation: ExploreObservation,
  stepIndex: number,
  evidence: PageEvidence,
  unstable = false,
): Observation {
  const result: Observation = {
    stepIndex,
    screenshotPath: evidence.screenshotPath,
    layoutPath: evidence.layoutPath,
    layout: observation.layout,
  };
  if (evidence.screenshot !== undefined) result.screenshot = evidence.screenshot;
  if (unstable) result.unstable = true;
  return result;
}

/** 记忆里的动作是脏数据：结构不对就返回 null，退回模型决策（不硬套）。 */
function tryParseAction(raw: unknown): PlannedAction | null {
  try {
    return parseAction(raw, '记忆路径');
  } catch {
    return null;
  }
}

/**
 * 当前页面的死路动作键：决策时直接跳过（跨轮经验）。
 * `guard-blocked` 不算「走死」——它的语义是「到不了」，过滤掉会让下一轮
 * 不再提这个入口，结论从 blocked 掉回 not-found（docs/05 §3.11）。
 */
function deadActionKeys(snapshot: MemorySnapshot, signature: string): string[] {
  const keys: string[] = [];
  for (const [key, entry] of Object.entries(snapshot.deadEnds)) {
    if (entry.pageSignature !== signature) continue;
    if (entry.kind === 'guard-blocked') continue;
    const index = key.indexOf('|');
    if (index === -1) continue;
    keys.push(key.slice(index + 1));
  }
  return keys;
}

/** 本页被护栏挡过的入口：只做提示，不参与候选过滤（docs/05 §3.11）。 */
function guardBlockedHints(snapshot: MemorySnapshot, signature: string): string[] {
  const keys: string[] = [];
  for (const [key, entry] of Object.entries(snapshot.deadEnds)) {
    if (entry.pageSignature !== signature || entry.kind !== 'guard-blocked') continue;
    const index = key.indexOf('|');
    if (index === -1) continue;
    const actionKey = key.slice(index + 1);
    // 提示里给人话：tapText:去结算(99+) → 去结算(99+)
    keys.push(actionKey.startsWith('tapText:') ? actionKey.slice('tapText:'.length) : actionKey);
  }
  return keys;
}

export async function runGoal(
  deps: GoalRunDeps,
  goal: GoalSpec,
  requirementId?: string,
): Promise<GoalRunResult> {
  const { device, store, run, decider, vision, trace, snapshot } = deps;
  const history: ExploreHistoryEntry[] = [];
  const triedByPage = new Map<string, Set<string>>();
  /** 页面指纹 + 方向 → 已滚次数：长页面需要连续滚动，不能按「重复动作」一次就挡死 */
  const scrollCounts = new Map<string, number>();
  /** 连续「滚了但页面没变」的次数：到上限后挡住滚动，逼模型换入口或收尾 */
  let noProgressScrolls = 0;
  /** 本轮滚动见过的页面指纹：滚回见过的页面说明在来回打转，不是翻页 */
  const scrollSeen = new Set<string>();
  /** 滚回见过的页面的次数：到上限后挡住所有方向的滚动 */
  let scrollRevisits = 0;
  const actions: string[] = [];
  const pagesSeen = new Set<string>();
  /** 本轮见过的页面文案（按指纹去重）：锚点唯一性抽检用，只存文案不存布局树 */
  const pageTexts: PageTexts[] = [];
  const pageTextSeen = new Set<string>();
  const notePageTexts = (current: ExploreObservation): void => {
    if (current.layout === null || pageTextSeen.has(current.signature)) return;
    pageTextSeen.add(current.signature);
    const texts = flatten(current.layout)
      .map((node) => node.text?.trim())
      .filter((text): text is string => text !== undefined && text !== '');
    const entry: PageTexts = { signature: current.signature, texts };
    if (current.title !== undefined) entry.title = current.title;
    pageTexts.push(entry);
  };
  const path: MemoryGoalStep[] = [];
  const deadEnds: GoalDeadEnd[] = [];
  const deterministicOnly = goal.successCriteria.every((criterion) => criterion.kind !== 'visual');

  let stepIndex = 1;
  let modelCalls = 0;
  /** 模型调用失败次数（空内容 / 超时 / 网络）：达到上限才收尾 blocked */
  let modelErrors = 0;
  /** 出界 / 错误页自恢复次数：写进 scope，报告要能看出结论是怎么来的 */
  let recoveries = 0;
  /** 上一次「声称已达成」被 judge 否决的原因：喂回下一轮，避免原地重复声称 */
  let claimRejection: string | undefined;
  /** 模型「想滚动但没写方向」是否已经重问过：每个目标只重问一次，避免死循环 */
  let scrollRetryUsed = false;
  /** 下一次决策要带的修正提示（重问滚动格式） */
  let retryHint: string | undefined;
  /** 期间被安全护栏挡住的入口（去结算 / 删除……）：收尾时把 not-found 升级为 blocked */
  let guardBlockedNote: string | undefined;
  let observation = await observe(device);
  if (observation.layout === null) {
    return {
      verdict: {
        goalId: goal.id,
        objective: goal.objective,
        status: 'blocked',
        reason: '拿不到布局树：设备可能掉线，或 App 不在前台（不伪造结论）',
        evidence: [],
        ...(requirementId === undefined ? {} : { requirementId }),
      },
      steps: 0,
      modelCalls: 0,
      path: [],
      deadEnds: [],
      pages: 0,
    };
  }
  pagesSeen.add(observation.signature);
  recordPage(snapshot, observation);
  notePageTexts(observation);
  let evidence = await capturePageEvidence(device, deps.pagesDir, observation);

  const scopeOf = (): CoverageScope => {
    const scope: CoverageScope = {
      steps: stepIndex - 1,
      pages: pagesSeen.size,
      actions: actions.slice(0, SCOPE_ACTION_LIMIT),
    };
    if (recoveries > 0) scope.recoveries = recoveries;
    return scope;
  };

  const judgeNow = async (): Promise<CoverageVerdict> => {
    const input = {
      runId: run.runId,
      goal,
      observation: observationOf(observation, stepIndex, evidence),
      errorPatterns: deps.errorPatterns,
      scope: scopeOf(),
      ...(requirementId === undefined ? {} : { requirementId }),
    };
    // 锚点唯一性抽检：本轮见过的页面文案回查，只提示不改结论（docs/09 R25）
    return withAnchorUniqueness(await judgeGoal(input, vision), pageTexts);
  };

  /**
   * 预算耗尽 / 走不动时的收尾：仍然让 judge 出结论，只在它判不了时补一句原因。
   * fallback='blocked' 用于「环境不允许继续」（离开 App / 拿不到布局树）：
   * 这时 judge 的 not-found 不能当结论，否则会把「到不了」写成「没找到」。
   */
  const conclude = async (
    reason: string,
    fallback: 'not-found' | 'blocked' = 'not-found',
  ): Promise<CoverageVerdict> => {
    const verdict = await judgeNow();
    if (verdict.status === 'verified' || verdict.status === 'blocked') return verdict;
    // 期间有入口被安全护栏挡住：到不了不等于没实现，最终结论升级为 blocked（docs/05 §3.12）
    const guarded = fallback === 'not-found' && guardBlockedNote !== undefined;
    if (fallback === 'blocked' || guarded) {
      // 主因只写一句，其余触发条件进 details：三个原因拼成一句话会被读成「同时成立」（docs/05 §3.12）
      const main = guarded ? '有入口被安全护栏挡住（到不了，不等于没实现）' : reason;
      const details = guarded
        ? [reason, '护栏拦截：' + guardBlockedNote, verdict.reason]
        : [verdict.reason];
      return { ...verdict, status: 'blocked', reason: main, details };
    }
    verdict.reason = reason + '；' + verdict.reason;
    return verdict;
  };

  const finish = (verdict: CoverageVerdict): GoalRunResult => ({
    verdict,
    steps: stepIndex - 1,
    modelCalls,
    path,
    deadEnds,
    pages: pagesSeen.size,
  });

  /**
   * 环境性中断的自恢复（docs/05 §3.12）：出界先 back，仍在外面就冷启动；错误页直接冷启动。
   * 每次消耗 1 步，用完才判 blocked——「点一下跳出 App」不该让整条目标作废。
   */
  const recover = async (kind: 'offapp' | 'errorpage', detail: string): Promise<boolean> => {
    if (recoveries >= deps.maxRecoveries) return false;
    recoveries += 1;
    trace.write({ kind: 'recover.start', step: stepIndex, detail: kind + '：' + detail });
    logger.warn(
      '第 ' + stepIndex + ' 步：' + detail + ' → 自恢复（' + recoveries + '/' + deps.maxRecoveries + '）',
    );
    if (kind === 'offapp') {
      // 多数系统应用（浏览器 / 相册）back 就回到被测 App，比冷启动便宜
      try {
        await runSteps(
          [planAction(stepIndex, INTENT_PREFIX + '恢复：返回', BACK_ACTION)],
          { run, device, store },
          { finishRun: false, overlay: deps.overlay, onEvent: deps.onEvent },
        );
      } catch (error) {
        logger.warn('恢复时按 back 失败：' + (error instanceof Error ? error.message : String(error)));
      }
      const afterBack = await device.foreground();
      if (afterBack !== null && afterBack.bundleId === deps.bundleName) {
        trace.write({ kind: 'recover.ok', step: stepIndex, detail: 'back 回到 ' + deps.bundleName });
        return true;
      }
    }
    try {
      await deps.relaunch();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      trace.write({ kind: 'recover.fail', step: stepIndex, detail: '冷启动失败：' + message });
      return false;
    }
    const afterLaunch = await device.foreground();
    const ok = afterLaunch === null || afterLaunch.bundleId === deps.bundleName;
    trace.write({
      kind: 'recover.ok',
      step: stepIndex,
      detail: ok ? '冷启动回到 ' + deps.bundleName : '冷启动后前台仍是 ' + afterLaunch.bundleId,
    });
    return ok;
  };

  /** 恢复后重新观测取证；拿不到布局树返回 false（调用方收尾 blocked）。 */
  const resume = async (before: string, kind: 'offapp' | 'errorpage'): Promise<boolean> => {
    stepIndex += 1;
    // 恢复后是重新进入的页面：之前「本页已试过」不再成立，否则回不到目标页
    // （导致出界的动作已记进 dead-ends，仍会被 deadActionKeys 过滤）
    triedByPage.clear();
    scrollCounts.clear();
    noProgressScrolls = 0;
    scrollSeen.clear();
    scrollRevisits = 0;
    const next = await observe(device);
    if (next.layout === null) return false;
    history.push({
      stepIndex,
      pageSignature: before,
      actionKey: 'recover:' + kind,
      nextSignature: next.signature,
    });
    observation = next;
    pagesSeen.add(next.signature);
    recordPage(snapshot, next);
    notePageTexts(next);
    evidence = await capturePageEvidence(device, deps.pagesDir, next);
    return true;
  };

  // 记忆里的成功路径：指纹一致才重放，不一致就整条放弃（不硬套）
  const memoryPath = snapshot.goals[goalKey(goal.objective)]?.path ?? [];
  let memoryIndex = 0;
  let replayActive = memoryPath.length > 0;
  /** 重放时沿用记忆里的原始理由：不把「记忆重放」写回 why，否则记忆会自我覆盖 */
  let replayWhy: string | undefined;
  const memoryHints: string[] = [];
  if (replayActive) {
    memoryHints.push(
      '记忆里有上次达成的 ' +
        memoryPath.length +
        ' 步路径，页面指纹一致时优先按它走（每步会校验到达页面，不一致就交回你决策）',
    );
  }

  for (;;) {
    deps.onStep?.(stepIndex);
    // 前台守卫：目标模式不走出界子流程，离开被测 App 就是「到不了」（docs/05 §3.12）
    const foreground = await device.foreground();
    if (foreground !== null && foreground.bundleId !== deps.bundleName) {
      // 把 App 切走的那个动作记进死路：恢复后不再点它
      const last = history[history.length - 1];
      if (last !== undefined) {
        deadEnds.push({
          key: deadEndKey(last.pageSignature, last.actionKey),
          pageSignature: last.pageSignature,
          actionKey: last.actionKey,
          kind: 'off-app',
          reason: '动作把 App 切到了 ' + foreground.bundleId,
        });
      }
      const before = observation.signature;
      const recovered = await recover('offapp', '离开了被测 App（当前 ' + foreground.bundleId + '）');
      if (!recovered || !(await resume(before, 'offapp'))) {
        return finish(
          await conclude(
            '探索期间离开了被测 App（当前 ' +
              foreground.bundleId +
              '），自恢复 ' +
              recoveries +
              ' 次仍回不来：解锁 / 回前台后重跑',
            'blocked',
          ),
        );
      }
      continue;
    }

    // 错误页也是环境性中断：先冷启动，别把「没渲染出来」当「没找到」（docs/09 R22）
    const errorHit = pageErrorHit(observation.layout, deps.errorPatterns);
    if (errorHit !== null) {
      const before = observation.signature;
      const recovered = await recover('errorpage', '页面命中错误页特征「' + errorHit + '」');
      if (!recovered || !(await resume(before, 'errorpage'))) {
        return finish(
          await conclude(
            '页面命中错误页特征「' + errorHit + '」，自恢复 ' + recoveries + ' 次仍不可用',
            'blocked',
          ),
        );
      }
      continue;
    }

    // 1. 便宜的先判：判据全是确定性的，每步都能直接复核，通过就不再调模型
    if (deterministicOnly) {
      const check = await judgeNow();
      if (check.status === 'verified' || check.status === 'blocked') return finish(check);
    }

    if (stepIndex > deps.maxSteps) {
      return finish(await conclude('步数上限 ' + deps.maxSteps + ' 步已用完'));
    }

    // 2. 记忆重放：页面指纹一致才用记录的动作，且不消耗模型调用
    let decision: GoalDecision | undefined;
    if (replayActive) {
      const memoryStep = memoryPath[memoryIndex];
      if (memoryStep === undefined) {
        replayActive = false;
      } else if (memoryStep.pageSignature !== observation.signature) {
        replayActive = false;
        logger.info('记忆路径与当前页面不一致，退回模型决策');
      } else {
        const action = tryParseAction(memoryStep.action);
        if (action === null) {
          replayActive = false;
          logger.warn('记忆路径里的动作结构不合法，退回模型决策');
        } else {
          decision = {
            stepIndex,
            pageSignature: observation.signature,
            candidates: [],
            chosen: action,
            reason: '记忆重放（上次达成路径）',
            model: 'memory',
            promptHash: 'memory',
            fromMemory: true,
          };
          replayWhy = memoryStep.why;
          memoryIndex += 1;
          trace.write({
            kind: 'memory.hit',
            step: stepIndex,
            detail: '重放第 ' + memoryIndex + ' 步：' + describeAction(action),
          });
        }
      }
    }

    // 3. 模型决策
    if (decision === undefined) {
      if (modelCalls >= deps.maxModelCalls) {
        return finish(await conclude('模型调用上限 ' + deps.maxModelCalls + ' 次已用完'));
      }
      const tried = triedSetOf(triedByPage, observation.signature);
      const blockedKeys = new Set<string>([...tried, ...deadActionKeys(snapshot, observation.signature)]);
      /** 滚动已经被守卫挡死：此时不该再让模型「补一个滚动方向」 */
      const scrollBlocked =
        noProgressScrolls >= SCROLL_NO_PROGRESS_LIMIT || scrollRevisits >= SCROLL_REVISIT_LIMIT;
      // 滚动是翻页：同一页同方向允许重复，到上限才挡（否则长页面滚一次就再也滚不动）
      // 连续滚到底（指纹不变）或来回滚回见过的页面后，两个方向一起挡死：
      // 只挡「试过的方向」不够，模型会换方向继续滚，照样把步数耗在原地
      if (scrollBlocked) {
        blockedKeys.add('scroll:down');
        blockedKeys.add('scroll:up');
      } else {
        for (const key of [...blockedKeys]) {
          if (!key.startsWith('scroll:')) continue;
          const direction = key.slice('scroll:'.length);
          const count = scrollCounts.get(observation.signature + '|' + direction) ?? 0;
          if (count < SCROLL_REPEAT_LIMIT) blockedKeys.delete(key);
        }
      }
      // 记忆里本页被护栏挡过的入口：只做提示，不参与候选过滤（docs/05 §3.11）
      const guardedBefore = guardBlockedHints(snapshot, observation.signature);
      // 调用已经发生：先计数，再解析；解析失败也要算一次预算
      modelCalls += 1;
      try {
        const hints = [
          ...memoryHints,
          ...(guardedBefore.length === 0
            ? []
            : ['本页这些入口被安全护栏挡住过（到不了，别再试）：' + guardedBefore.join('、')]),
          ...(noProgressScrolls >= SCROLL_NO_PROGRESS_LIMIT
            ? ['连续 ' + noProgressScrolls + ' 次滚动页面没有变化，可能已经到底：不要再滚，换入口或收尾']
            : []),
          ...(scrollRevisits >= SCROLL_REVISIT_LIMIT
            ? ['来回滚动没有出现新内容：不要再滚，换入口或收尾']
            : []),
          ...(retryHint === undefined ? [] : [retryHint]),
          ...(claimRejection === undefined
            ? []
            : [
                '上一次声称已达成被 judge 否决：' +
                  claimRejection +
                  '；不要重复声称，继续找能补齐判据的入口',
              ]),
        ];
        // 只喂一次：下一次决策若还失败，不再重复同一条提示
        retryHint = undefined;
        decision = await decideGoalStep(
          decider,
          {
            stepIndex,
            observation,
            history,
            tried: [...blockedKeys],
            goal,
            memoryHints: hints,
          },
          blockedKeys,
        );
      } catch (error) {
        if (error instanceof NoCandidateError) {
          // 模型想滚动但只写了 elementIndex:-1 / key=scroll：重问一次，别直接按返回把页面退掉
          if (error.scrollIntent && !scrollRetryUsed && !scrollBlocked) {
            if (modelCalls >= deps.maxModelCalls) {
              return finish(await conclude('模型调用上限 ' + deps.maxModelCalls + ' 次已用完'));
            }
            scrollRetryUsed = true;
            modelCalls += 1;
            retryHint =
              '上一步你想滚动但没写方向：滚动必须写成 {"scroll":"down"} 或 {"scroll":"up"}；不要只写 elementIndex:-1。';
            logger.warn(
              '第 ' + stepIndex + ' 步：模型想滚动但没写方向，重问一次（消耗 1 次模型调用）',
            );
            history.push({
              stepIndex,
              pageSignature: observation.signature,
              actionKey: 'scroll-format-retry',
              nextSignature: observation.signature,
            });
            stepIndex += 1;
            continue;
          }
          // 模型没给出可执行候选：先按「回上一页」兜底一次（每页只兜一次）
          logger.warn('第 ' + stepIndex + ' 步：' + error.message);
          if (error.guardBlocked) {
            guardBlockedNote = error.message;
            // 记进死路（kind=guard-blocked）：只做提示与报告，不参与候选过滤（docs/05 §3.11）
            for (const blockedKey of error.blockedKeys) {
              deadEnds.push({
                key: deadEndKey(observation.signature, blockedKey),
                pageSignature: observation.signature,
                actionKey: blockedKey,
                kind: 'guard-blocked',
                reason: '入口被安全护栏挡住（EXPLORE_BLOCK_TEXTS / EXPLORE_EXIT_TEXTS）',
              });
            }
          }
          if (blockedKeys.has(actionKeyOf(BACK_ACTION))) {
            const reason = '本页已无新动作（' + error.message + '；返回也试过）';
            // 入口存在但被安全护栏挡住 = 到不了，不能写成「没找到」（docs/05 §3.12）
            return finish(await conclude(reason, error.guardBlocked ? 'blocked' : 'not-found'));
          }
          decision = {
            stepIndex,
            pageSignature: observation.signature,
            candidates: [],
            reason: '模型没有合规候选，回上一页',
            model: 'fallback',
            promptHash: 'fallback',
          };
        } else {
          // 单次模型失败（空内容 / 超时 / 网络）不算整轮失败：消耗一步继续，累计到上限才收尾
          modelErrors += 1;
          const message = error instanceof Error ? error.message : String(error);
          logger.warn(
            '第 ' +
              stepIndex +
              ' 步：模型决策失败（' +
              message +
              '），已失败 ' +
              modelErrors +
              '/' +
              MODEL_ERROR_LIMIT +
              ' 次',
          );
          if (modelErrors >= MODEL_ERROR_LIMIT) throw error;
          history.push({
            stepIndex,
            pageSignature: observation.signature,
            actionKey: 'model-error',
            nextSignature: observation.signature,
          });
          stepIndex += 1;
          continue;
        }
      }
      if (decision.assessment !== undefined) logger.info('第 ' + stepIndex + ' 步判断：' + decision.assessment);
      if (decision.goalReached === true) {
        const claim = await judgeNow();
        const accepted = claim.status === 'verified';
        trace.write({
          kind: 'goal.claim',
          step: stepIndex,
          ok: accepted,
          detail: accepted ? 'judge 认可：' + claim.reason : 'judge 不认可：' + claim.reason,
        });
        if (accepted) return finish(claim);
        // 否决后不按 back：模型说的是「不用再点」，按 back 只会把 App 退到后台。
        // 把否决原因喂回下一轮（消耗一步）；如果模型同时给了候选，就继续执行候选。
        claimRejection = claim.reason;
        logger.warn('第 ' + stepIndex + ' 步：模型声称已达成，judge 不认可：' + claim.reason);
        if (decision.chosen === undefined) {
          history.push({
            stepIndex,
            pageSignature: observation.signature,
            actionKey: 'claim-rejected',
            nextSignature: observation.signature,
          });
          stepIndex += 1;
          continue;
        }
      }
    }

    const chosen = decision.chosen;
    const action = chosen ?? BACK_ACTION;
    const intent = chosen === undefined ? '本页已无新动作，回上一页' : describeAction(chosen);
    await store.saveGoalDecision(run, decision);
    logger.info(
      '第 ' + stepIndex + ' 步：' + intent + (decision.fromMemory === true ? '（记忆重放）' : ''),
    );

    // 滚动序列的起点也是「见过的页面」：滚出去再滚回来同样算回头
    if (action.type === 'scroll' && scrollSeen.size === 0) scrollSeen.add(observation.signature);
    const executed = await executeStep(deps, stepIndex, intent, action);
    const actionKey = actionKeyOf(action);
    actions.push(actionKey);
    triedSetOf(triedByPage, observation.signature).add(actionKey);
    if (action.type === 'scroll') {
      const scrollKey = observation.signature + '|' + action.direction;
      scrollCounts.set(scrollKey, (scrollCounts.get(scrollKey) ?? 0) + 1);
    }

    if (!executed.ok) {
      deadEnds.push({
        key: deadEndKey(observation.signature, actionKey),
        pageSignature: observation.signature,
        actionKey,
        kind: 'error',
        reason: '动作执行失败：' + executed.error,
      });
      // 记忆里的动作执行失败：这条路径已不可信，停止重放（不带着错位下标继续走）
      if (decision.fromMemory === true) {
        replayActive = false;
        trace.write({
          kind: 'memory.miss',
          step: stepIndex,
          detail: '记忆第 ' + memoryIndex + ' 步执行失败，停止重放：' + executed.error,
        });
      }
      history.push({ stepIndex, pageSignature: observation.signature, actionKey });
      stepIndex += 1;
      observation = await observe(device);
      if (observation.layout === null) {
        return finish(await conclude('动作失败后拿不到布局树', 'blocked'));
      }
      evidence = await capturePageEvidence(device, deps.pagesDir, observation);
      continue;
    }

    const samePage = executed.next.signature === observation.signature;
    history.push({
      stepIndex,
      pageSignature: observation.signature,
      actionKey,
      nextSignature: executed.next.signature,
    });
    const step: MemoryGoalStep = {
      pageSignature: observation.signature,
      action,
      nextSignature: executed.next.signature,
      actionKey,
      result: samePage ? 'no-change' : 'ok',
    };
    const observedTitle = titleOf(executed.next.layout);
    if (observedTitle !== undefined) step.observed = observedTitle;
    const stepWhy = decision.fromMemory === true ? replayWhy : decision.reason;
    if (stepWhy !== undefined && stepWhy !== '') {
      step.why = stepWhy.length > WHY_MAX_CHARS ? stepWhy.slice(0, WHY_MAX_CHARS) : stepWhy;
    }
    path.push(step);

    // 记忆重放逐步校验：到达页面与记录不一致就停止重放，从当前页交给模型（docs/09 R28）
    if (decision.fromMemory === true) {
      const expected = memoryPath[memoryIndex - 1]?.nextSignature;
      if (expected !== undefined && expected !== executed.next.signature) {
        replayActive = false;
        trace.write({
          kind: 'memory.miss',
          step: stepIndex,
          detail:
            '记忆第 ' +
            memoryIndex +
            ' 步预期到 ' +
            expected.slice(0, 8) +
            '，实际到 ' +
            executed.next.signature.slice(0, 8) +
            '：停止重放，交给模型',
        });
        logger.warn('记忆路径第 ' + memoryIndex + ' 步与预期页面不一致，停止重放（已走的步数保留）');
      }
    }

    logger.info(
      '第 ' +
        stepIndex +
        ' 步：动作完成 → ' +
        pageLabel(observation) +
        ' → ' +
        pageLabel(executed.next) +
        (samePage ? '（页面未变化）' : ''),
    );
    if (samePage) {
      deadEnds.push({
        key: deadEndKey(observation.signature, actionKey),
        pageSignature: observation.signature,
        actionKey,
        kind: 'no-change',
        reason: '动作执行成功但页面没变',
      });
    }
    if (action.type === 'scroll') {
      noProgressScrolls = samePage ? noProgressScrolls + 1 : 0;
      if (scrollSeen.has(executed.next.signature)) {
        scrollRevisits += 1;
      } else {
        scrollSeen.add(executed.next.signature);
      }
    } else if (!samePage) {
      noProgressScrolls = 0;
      scrollSeen.clear();
      scrollRevisits = 0;
    }
    pagesSeen.add(executed.next.signature);
    recordPage(snapshot, executed.next, actionKey);
    notePageTexts(executed.next);
    observation = executed.next;
    evidence = {
      screenshotPath: executed.artifacts.screenshotPath,
      layoutPath: executed.artifacts.layoutPath,
      ...(executed.screenshot === undefined ? {} : { screenshot: executed.screenshot }),
    };
    stepIndex += 1;

    if (samePage && chosen === undefined) {
      return finish(await conclude('本页已无新动作，回退也没有改变页面'));
    }
  }
}

async function executeStep(
  deps: GoalRunDeps,
  index: number,
  intent: string,
  action: PlannedAction,
): Promise<ExecutedStep> {
  const step = planAction(index, INTENT_PREFIX + intent, action);
  const result = await runSteps(
    [step],
    { run: deps.run, device: deps.device, store: deps.store },
    { finishRun: false, overlay: deps.overlay, onEvent: deps.onEvent },
  );
  const stepResult = result.steps[0];
  if (stepResult === undefined) return { ok: false, error: '执行结果为空（不应发生）' };
  if (!stepResult.ok) return { ok: false, error: stepResult.error ?? '未知错误' };
  if (stepResult.artifacts === undefined) return { ok: false, error: '没有取证产物' };
  const next = await observe(deps.device);
  // 只有开了视觉才读字节：纯确定性目标不需要为每步多读一次磁盘
  const screenshot =
    deps.vision === undefined ? undefined : await readFile(stepResult.artifacts.screenshotPath);
  return {
    ok: true,
    next,
    artifacts: stepResult.artifacts,
    ...(screenshot === undefined ? {} : { screenshot }),
  };
}


