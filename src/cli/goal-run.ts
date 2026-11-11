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
import { judgeGoal } from '../judge/coverage.js';
import type { Observation, VisionJudge } from '../judge/index.js';
import { logger } from '../logger/index.js';
import { flatten, signatureOf } from '../perception/index.js';
import { describeAction, planAction } from '../plan/index.js';
import { runSteps } from '../runner/index.js';
import {
  deadEndKey,
  goalKey,
  type FileStore,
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
/** 搜索范围里最多记多少个入口：报告要能读，不是流水账。 */
const SCOPE_ACTION_LIMIT = 20;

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
  return { signature: signatureOf(layout), layout };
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
    if (node.bounds.top > limit) continue;
    return text.length > TITLE_MAX_CHARS ? text.slice(0, TITLE_MAX_CHARS) : text;
  }
  return undefined;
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

/** 当前页面的死路动作键：决策时直接跳过（跨轮经验）。 */
function deadActionKeys(snapshot: MemorySnapshot, signature: string): string[] {
  const keys: string[] = [];
  for (const [key, entry] of Object.entries(snapshot.deadEnds)) {
    if (entry.pageSignature !== signature) continue;
    const index = key.indexOf('|');
    if (index === -1) continue;
    keys.push(key.slice(index + 1));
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
  const actions: string[] = [];
  const pagesSeen = new Set<string>();
  const path: MemoryGoalStep[] = [];
  const deadEnds: GoalDeadEnd[] = [];
  const deterministicOnly = goal.successCriteria.every((criterion) => criterion.kind !== 'visual');

  let stepIndex = 1;
  let modelCalls = 0;
  /** 上一次「声称已达成」被 judge 否决的原因：喂回下一轮，避免原地重复声称 */
  let claimRejection: string | undefined;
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
  let evidence = await capturePageEvidence(device, deps.pagesDir, observation);

  const scopeOf = (): CoverageScope => ({
    steps: stepIndex - 1,
    pages: pagesSeen.size,
    actions: actions.slice(0, SCOPE_ACTION_LIMIT),
  });

  const judgeNow = (): Promise<CoverageVerdict> => {
    const input = {
      runId: run.runId,
      goal,
      observation: observationOf(observation, stepIndex, evidence),
      errorPatterns: deps.errorPatterns,
      scope: scopeOf(),
      ...(requirementId === undefined ? {} : { requirementId }),
    };
    return judgeGoal(input, vision);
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
    if (fallback === 'blocked') {
      return { ...verdict, status: 'blocked', reason: reason + '；' + verdict.reason };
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

  // 记忆里的成功路径：指纹一致才重放，不一致就整条放弃（不硬套）
  const memoryPath = snapshot.goals[goalKey(goal.objective)]?.path ?? [];
  let memoryIndex = 0;
  let replayActive = memoryPath.length > 0;
  const memoryHints: string[] = [];
  if (replayActive) {
    memoryHints.push('记忆里有上次达成的 ' + memoryPath.length + ' 步路径，页面指纹一致时优先按它走');
  }

  for (;;) {
    deps.onStep?.(stepIndex);
    // 前台守卫：目标模式不走出界子流程，离开被测 App 就是「到不了」（docs/05 §3.12）
    const foreground = await device.foreground();
    if (foreground !== null && foreground.bundleId !== deps.bundleName) {
      return finish(
        await conclude(
          '探索期间离开了被测 App（当前 ' + foreground.bundleId + '）：目标模式不走出界子流程，解锁 / 回前台后重跑',
          'blocked',
        ),
      );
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
      // 调用已经发生：先计数，再解析；解析失败也要算一次预算
      modelCalls += 1;
      try {
        const hints =
          claimRejection === undefined
            ? memoryHints
            : [
                ...memoryHints,
                '上一次声称已达成被 judge 否决：' +
                  claimRejection +
                  '；不要重复声称，继续找能补齐判据的入口',
              ];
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
          // 模型没给出可执行候选：先按「回上一页」兜底一次（每页只兜一次）
          if (blockedKeys.has(actionKeyOf(BACK_ACTION))) {
            return finish(await conclude('本页已无新动作（模型没有合规候选，返回也试过）'));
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
          throw error;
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

    const executed = await executeStep(deps, stepIndex, intent, action);
    const actionKey = actionKeyOf(action);
    actions.push(actionKey);
    triedSetOf(triedByPage, observation.signature).add(actionKey);

    if (!executed.ok) {
      deadEnds.push({
        key: deadEndKey(observation.signature, actionKey),
        pageSignature: observation.signature,
        actionKey,
        reason: '动作执行失败：' + executed.error,
      });
      history.push({ stepIndex, pageSignature: observation.signature, actionKey });
      stepIndex += 1;
      observation = await observe(device);
      if (observation.layout === null) {
        return finish(await conclude('动作失败后拿不到布局树', 'blocked'));
      }
      evidence = await capturePageEvidence(device, deps.pagesDir, observation);
      continue;
    }

    history.push({
      stepIndex,
      pageSignature: observation.signature,
      actionKey,
      nextSignature: executed.next.signature,
    });
    path.push({ pageSignature: observation.signature, action });

    const samePage = executed.next.signature === observation.signature;
    if (samePage) {
      deadEnds.push({
        key: deadEndKey(observation.signature, actionKey),
        pageSignature: observation.signature,
        actionKey,
        reason: '动作执行成功但页面没变',
      });
    }
    pagesSeen.add(executed.next.signature);
    recordPage(snapshot, executed.next, actionKey);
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


