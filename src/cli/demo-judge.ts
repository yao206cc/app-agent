/**
 * 阶段 4 演示入口：读证据 → 判定 → 出报告（docs/08 §三）。
 *
 * 用法：
 *   npm run demo:judge -- --points data/runs/prd-xxx/points.json --run data/runs/run-xxx
 *
 * 不需要设备：只读运行目录里的截图与布局树，所以结论可重放、可复核。
 * 退出码：0 = 全部定点 pass；1 = 有 fail / blocked / uncertain，或输入不合法。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfigFromEnv } from '../config/index.js';
import type { LayoutNode, Step, Verdict, VerificationPoint } from '../contracts/index.js';
import { createInference } from '../inference/index.js';
import {
  assertionIdOf,
  createVisionJudge,
  judgePoint,
  type Observation,
  type VisionJudge,
} from '../judge/index.js';
import { logger, setLogLevel } from '../logger/index.js';
import { renderMarkdown, summarize, type ReportPoint } from '../report/index.js';
import {
  stepDirName,
  TraceWriter,
  type PreflightCheckRecord,
  type PreflightRecord,
} from '../store/index.js';
import { parsePoints } from '../target/index.js';
import { readFlag } from './args.js';
import { createLlmTrace } from './llm-trace.js';

interface PointGroup {
  pointId: string;
  title: string;
  priority: 'P0' | 'P1' | 'P2';
  stepIndexes: number[];
}

interface RunMeta {
  runId: string;
  device: string;
  bundleName: string;
  startedAt: string;
  finishedAt?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(path: string): Promise<unknown> {
  const raw = await readFile(path, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(path + ' 不是合法 JSON：' + reason);
  }
}

function parseGroups(raw: unknown): PointGroup[] {
  if (!isRecord(raw) || !Array.isArray(raw.groups)) throw new Error('plan.json 缺少 groups');
  return raw.groups.map((item, index) => {
    if (!isRecord(item)) throw new Error('plan.json groups[' + index + '] 不是对象');
    const { pointId, title, priority, stepIndexes } = item;
    if (typeof pointId !== 'string' || typeof title !== 'string') {
      throw new Error('plan.json groups[' + index + '] 缺少 pointId / title');
    }
    if (priority !== 'P0' && priority !== 'P1' && priority !== 'P2') {
      throw new Error('plan.json groups[' + index + '] 的 priority 非法');
    }
    if (!Array.isArray(stepIndexes) || !stepIndexes.every((n) => typeof n === 'number')) {
      throw new Error('plan.json groups[' + index + '] 的 stepIndexes 非法');
    }
    return { pointId, title, priority, stepIndexes };
  });
}

function parseSteps(raw: unknown): Step[] {
  if (!isRecord(raw) || !Array.isArray(raw.steps)) throw new Error('plan.json 缺少 steps');
  return raw.steps.map((item, index) => {
    if (!isRecord(item)) throw new Error('plan.json steps[' + index + '] 不是对象');
    const { index: stepIndex, intent, phase } = item;
    if (typeof stepIndex !== 'number' || typeof intent !== 'string') {
      throw new Error('plan.json steps[' + index + '] 缺少 index / intent');
    }
    const step: Step = { index: stepIndex, intent };
    if (phase === 'precondition' || phase === 'action' || phase === 'observe') step.phase = phase;
    return step;
  });
}

function parseRunMeta(raw: unknown): RunMeta {
  if (!isRecord(raw)) throw new Error('run.json 不是对象');
  const { runId, device, bundleName, startedAt, finishedAt } = raw;
  if (typeof runId !== 'string' || typeof device !== 'string' || typeof bundleName !== 'string') {
    throw new Error('run.json 缺少 runId / device / bundleName');
  }
  if (typeof startedAt !== 'string') throw new Error('run.json 缺少 startedAt');
  const meta: RunMeta = { runId, device, bundleName, startedAt };
  if (typeof finishedAt === 'string') meta.finishedAt = finishedAt;
  return meta;
}

/** 只取 phase='observe' 的那一步：断言判的是动作之后的页面，不是动作之前。 */
function observeStepIndex(group: PointGroup, steps: Step[]): number {
  const byIndex = new Map(steps.map((step) => [step.index, step]));
  const hit = group.stepIndexes.find((index) => byIndex.get(index)?.phase === 'observe');
  if (hit === undefined) {
    throw new Error('定点 ' + group.pointId + ' 没有 observe 步：计划里缺少取证步，无法判定');
  }
  return hit;
}

/**
 * 布局树结构校验。
 *
 * 证据是磁盘上的 JSON，可能是旧版本写的、也可能被截断；
 * 直接当 LayoutNode 用等于相信脏数据，所以逐层校验后再交给 judge。
 */
function parseLayout(raw: unknown): LayoutNode | null {
  if (!isRecord(raw)) return null;
  const bounds = raw.bounds;
  if (!isRecord(bounds)) return null;
  const { left, top, right, bottom } = bounds;
  if (
    typeof left !== 'number' ||
    typeof top !== 'number' ||
    typeof right !== 'number' ||
    typeof bottom !== 'number'
  ) {
    return null;
  }
  const childrenRaw = raw.children;
  const children: LayoutNode[] = [];
  if (Array.isArray(childrenRaw)) {
    for (const child of childrenRaw) {
      const parsed = parseLayout(child);
      if (parsed === null) return null;
      children.push(parsed);
    }
  }
  const node: LayoutNode = { bounds: { left, top, right, bottom }, clickable: raw.clickable === true, children };
  if (typeof raw.text === 'string') node.text = raw.text;
  if (typeof raw.type === 'string') node.type = raw.type;
  return node;
}

async function readObservation(
  runDir: string,
  stepIndex: number,
  withScreenshot: boolean,
  unstable: boolean,
): Promise<Observation> {
  const dir = join(runDir, stepDirName(stepIndex));
  const screenshotPath = join(dir, 'screenshot.png');
  const layoutPath = join(dir, 'layout.json');
  let layout: LayoutNode | null = null;
  try {
    layout = parseLayout(await readJson(layoutPath));
  } catch {
    layout = null;
  }
  const observation: Observation = {
    stepIndex,
    screenshotPath,
    layoutPath: layout === null ? null : layoutPath,
    layout,
  };
  // 取证期间页面仍在变化：把 runner 的结论带进 judge，否则重放时会把不自洽的证据当稳定证据判
  if (unstable) observation.unstable = true;
  // 截图只在有视觉断言时读：2.4MB 一张，没必要每条定点都塞进内存
  if (withScreenshot) observation.screenshot = await readFile(screenshotPath);
  return observation;
}

/** run.json 里 runner 标记为 unstable 的步号集合（老 run 没有该字段 = 空集）。 */
function parseUnstableSteps(raw: unknown): Set<number> {
  const unstable = new Set<number>();
  if (!isRecord(raw) || !Array.isArray(raw.steps)) return unstable;
  for (const item of raw.steps) {
    if (!isRecord(item)) continue;
    if (typeof item.index === 'number' && item.unstable === true) unstable.add(item.index);
  }
  return unstable;
}

/**
 * run.json 里「因数据态没跑」的定点（docs/05 §3.5）。老 run 没有该字段 = 空表。
 * 这些定点一步都没执行，没有证据可判：整条 blocked，**不许判 fail**。
 */
function parseStateBlocks(raw: unknown): Map<string, { stateId: string; reason: string }> {
  const blocks = new Map<string, { stateId: string; reason: string }>();
  if (!isRecord(raw) || !Array.isArray(raw.stateBlocks)) return blocks;
  for (const item of raw.stateBlocks) {
    if (!isRecord(item)) continue;
    const { pointId, stateId, reason } = item;
    if (typeof pointId !== 'string' || typeof stateId !== 'string' || typeof reason !== 'string') continue;
    blocks.set(pointId, { stateId, reason });
  }
  return blocks;
}

function parsePreflight(raw: unknown): PreflightRecord | undefined {
  if (!isRecord(raw) || !isRecord(raw.preflight)) return undefined;
  const { ok, checkedAt, reasons, advice, warnings, profile, checks } = raw.preflight;
  if (typeof ok !== 'boolean' || typeof checkedAt !== 'string') return undefined;
  return {
    ok,
    checkedAt,
    // 老 run 没有 profile / checks / warnings：按「未知场景 + 空明细」读，不猜
    profile: typeof profile === 'string' ? profile : 'unknown',
    checks: parsePreflightChecks(checks),
    reasons: Array.isArray(reasons) ? reasons.filter((item): item is string => typeof item === 'string') : [],
    advice: Array.isArray(advice) ? advice.filter((item): item is string => typeof item === 'string') : [],
    warnings: Array.isArray(warnings)
      ? warnings.filter((item): item is string => typeof item === 'string')
      : [],
  };
}

/** 前置检查明细（docs/05 §3.6）：老 run 没有该字段 = 空表。 */
function parsePreflightChecks(raw: unknown): PreflightCheckRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: PreflightCheckRecord[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const { id, status, detail } = item;
    if (typeof id !== 'string') continue;
    if (status !== 'pass' && status !== 'warn' && status !== 'block' && status !== 'skip') continue;
    out.push(typeof detail === 'string' ? { id, status, detail } : { id, status });
  }
  return out;
}

function printVerdicts(points: ReportPoint[]): void {
  for (const point of points) {
    const status = summarize(point.verdicts);
    logger.info('[' + point.priority + '] ' + point.pointId + ' → ' + status);
    for (const verdict of point.verdicts) {
      logger.info('    ' + verdict.assertionId + ' ' + verdict.status + '：' + verdict.reason);
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const pointsPath = readFlag(argv, 'points');
  const runDir = readFlag(argv, 'run');
  if (pointsPath === undefined || runDir === undefined) {
    throw new Error('用法：npm run demo:judge -- --points <points.json> --run <data/runs/run-xxx>');
  }

  const config = loadConfigFromEnv();
  setLogLevel(config.log.level);
  const points: VerificationPoint[] = parsePoints(await readJson(pointsPath));
  const planRaw = await readJson(join(runDir, 'plan.json'));
  const groups = parseGroups(planRaw);
  const steps = parseSteps(planRaw);
  const runRaw = await readJson(join(runDir, 'run.json'));
  const meta = parseRunMeta(runRaw);
  const unstableSteps = parseUnstableSteps(runRaw);
  const stateBlocks = parseStateBlocks(runRaw);
  const preflight = parsePreflight(runRaw);
  if (preflight !== undefined && !preflight.ok) {
    logger.error('前置检查未通过：' + preflight.reasons.join('；'));
    for (const tip of preflight.advice) logger.info('  建议：' + tip);
  }
  if (preflight !== undefined) {
    for (const warning of preflight.warnings) logger.warn('前置检查告警：' + warning);
  }

  const byId = new Map(points.map((point) => [point.id, point]));
  const missing = groups.filter((group) => !byId.has(group.pointId)).map((group) => group.pointId);
  if (missing.length > 0) {
    throw new Error('points.json 里没有这些定点：' + missing.join(' / ') + '（points 与 run 不是同一次执行？）');
  }

  // 视觉判卷按需构造：没有 visual 断言就不要求配 VISION_MODEL_*，也不发任何请求
  const needsVision = points.some((point) =>
    point.assertions.some((assertion) => assertion.kind === 'visual'),
  );
  // 视觉判卷的模型调用也进同一条 trace（docs/05 §3.10）：judge 在 run 之后追加，seq 续写
  const llmTrace = createLlmTrace({ level: config.log.llmTrace });
  llmTrace.attach(new TraceWriter(join(runDir, 'trace.jsonl')));
  const vision: VisionJudge | undefined = needsVision
    ? createVisionJudge(
        createInference(config.vision, { label: 'VISION_MODEL', onCall: llmTrace.onCall }),
      )
    : undefined;
  if (needsVision) logger.info('视觉断言：已启用（模型 ' + (config.vision.model ?? '?') + '）');

  const reportPoints: ReportPoint[] = [];
  const allVerdicts: Verdict[] = [];
  for (const group of groups) {
    const point = byId.get(group.pointId);
    if (point === undefined) continue;
    if (preflight !== undefined && !preflight.ok) {
      const reason =
        '运行前置检查未通过：' +
        preflight.reasons.join('；') +
        (preflight.advice.length > 0 ? '。建议：' + preflight.advice.join('；') : '');
      const verdicts: Verdict[] = point.assertions.map((_, index) => ({
        pointId: point.id,
        assertionId: assertionIdOf(point.id, index),
        runId: meta.runId,
        status: 'blocked',
        confidence: 0,
        reason,
        evidence: [join(runDir, 'run.json')],
      }));
      allVerdicts.push(...verdicts);
      reportPoints.push({ pointId: group.pointId, title: group.title, priority: group.priority, verdicts });
      continue;
    }
    const block = stateBlocks.get(group.pointId);
    if (block !== undefined) {
      const verdicts: Verdict[] = point.assertions.map((_, index) => ({
        pointId: point.id,
        assertionId: assertionIdOf(point.id, index),
        runId: meta.runId,
        status: 'blocked',
        confidence: 0,
        reason: '数据态「' + block.stateId + '」没构造出来：' + block.reason,
        evidence: [join(runDir, 'run.json')],
      }));
      allVerdicts.push(...verdicts);
      reportPoints.push({ pointId: group.pointId, title: group.title, priority: group.priority, verdicts });
      continue;
    }
    const needsShot = point.assertions.some((assertion) => assertion.kind === 'visual');
    const stepIndex = observeStepIndex(group, steps);
    const observation = await readObservation(runDir, stepIndex, needsShot, unstableSteps.has(stepIndex));
    const verdicts = await judgePoint(
      {
        runId: meta.runId,
        point,
        observation,
        errorPatterns: config.judge.errorPatterns,
      },
      vision,
    );
    allVerdicts.push(...verdicts);
    reportPoints.push({ pointId: group.pointId, title: group.title, priority: group.priority, verdicts });
  }

  await writeFile(join(runDir, 'verdicts.json'), JSON.stringify(allVerdicts, null, 2), 'utf8');
  const markdown = renderMarkdown({
    runId: meta.runId,
    device: meta.device,
    bundleName: meta.bundleName,
    startedAt: meta.startedAt,
    ...(meta.finishedAt === undefined ? {} : { finishedAt: meta.finishedAt }),
    points: reportPoints,
  });
  await writeFile(join(runDir, 'report.md'), markdown, 'utf8');

  printVerdicts(reportPoints);
  // 分开数：把「阻塞」并进「未通过」会让人去查不存在的 bug（docs/05 §3.5）
  const count = (status: string): number =>
    reportPoints.filter((point) => summarize(point.verdicts) === status).length;
  const failed = reportPoints.length - count('pass');
  logger.info('报告：' + join(runDir, 'report.md'));
  logger.info(
    '结论：' + count('pass') + ' 通过 / ' + count('fail') + ' 失败 / ' + count('blocked') + ' 阻塞 / ' +
      count('uncertain') + ' 判不了（共 ' + reportPoints.length + ' 条）',
  );
  if (failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exitCode = 1;
});
