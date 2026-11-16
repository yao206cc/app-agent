/**
 * 阶段 7 入口：目标驱动探索 / PRD 覆盖（docs/05 §3.12 / docs/08 阶段 7）。
 *
 * 用法：
 *   npm run demo:goal -- --goal "在商品详情页确认加入购物车后角标 +1" --env uat
 *   npm run demo:goal -- --prd https://joyspace.jd.com/sheets/xxx --env uat
 *   npm run demo:goal -- --file ./data/prd.md --dry-run
 *
 * 与 demo:explore 的分工：好奇心探索没有目标，只产出页面地图；目标驱动探索
 * 有 successCriteria，结论由 judge 复核后落 coverage.json（docs/07 准则 1）。
 *
 * 退出码：0 = 所有目标都有结论（verified / not-found / uncertain）；
 *         1 = 前置检查未过、模型不可用，或存在 blocked（到不了 / 判不了）。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfigFromEnv } from '../config/index.js';
import type {
  CoverageVerdict,
  GoalSpec,
  Requirement,
  TraceSink,
} from '../contracts/index.js';
import { discoverDevices, selectDevice } from '../device/discovery.js';
import { createDevice } from '../device/registry.js';
import { createGoalDecider } from '../explore/index.js';
import { createInference, InferenceConfigError } from '../inference/index.js';
import { createVisionJudge, type VisionJudge } from '../judge/index.js';
import { logger, setLogLevel } from '../logger/index.js';
import {
  FileStore,
  MemoryStore,
  goalKey,
  type MemorySnapshot,
} from '../store/index.js';
import { parseGoal, parseRequirements } from '../target/index.js';
import { openApp } from './app-session.js';
import { hasFlag, readFlag } from './args.js';
import { planBlockTexts, readEnvironmentRequest, switchEnvironment } from './environment.js';
import { buildCoverageReport, printCoverage } from './goal-coverage.js';
import { runGoal, type GoalRunResult } from './goal-run.js';
import { createLlmTrace } from './llm-trace.js';
import { runPreflight } from './preflight/index.js';
import { readSession } from './session.js';
import { fetchJoyspaceDoc } from './prd-intake.js';

interface Source {
  kind: 'goal' | 'prd';
  ref: string;
  text: string;
}

function readPositiveInt(argv: string[], name: string, fallback: number): number {
  const raw = readFlag(argv, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('--' + name + ' 必须是正整数，当前是「' + raw + '」');
  }
  return value;
}

async function readSource(argv: string[], joyspaceCmd: string): Promise<Source> {
  const goal = readFlag(argv, 'goal');
  const prd = readFlag(argv, 'prd');
  const file = readFlag(argv, 'file');
  const given = [goal, prd, file].filter((value) => value !== undefined).length;
  if (given === 0) {
    throw new Error(
      '用法：npm run demo:goal -- --goal "<一句话目标>" 或 --prd <joyspace-url> 或 --file <本地 md>（三者只能选一个）',
    );
  }
  if (given > 1) throw new Error('--goal / --prd / --file 只能选一个：目标来源必须唯一');
  if (goal !== undefined) return { kind: 'goal', ref: goal, text: goal };
  if (prd !== undefined) {
    logger.info('读取 JoySpace：' + prd);
    const doc = await fetchJoyspaceDoc(prd, { cmd: joyspaceCmd });
    logger.info('标题：' + doc.title + '（正文 ' + doc.body.length + ' 字符）');
    return { kind: 'prd', ref: prd, text: doc.body };
  }
  const path = file ?? '';
  const markdown = await readFile(path, 'utf8');
  logger.info('读取本地文件：' + path + '（' + markdown.length + ' 字符）');
  return { kind: 'prd', ref: path, text: markdown };
}

function describeGoal(index: number, goal: GoalSpec): string {
  return (
    '  ' +
    (index + 1) +
    '. ' +
    goal.id +
    ' · ' +
    goal.objective +
    '（判据 ' +
    goal.successCriteria.length +
    ' 条' +
    (goal.hints === undefined ? '' : ' / 线索 ' + goal.hints.length + ' 条') +
    '）'
  );
}

function blockedVerdicts(goals: GoalSpec[], reason: string): CoverageVerdict[] {
  return goals.map((goal) => ({
    goalId: goal.id,
    objective: goal.objective,
    status: 'blocked',
    reason,
    evidence: [],
  }));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfigFromEnv();
  setLogLevel(config.log.level);
  const envRequest = readEnvironmentRequest(argv, config.environment);
  const maxSteps = readPositiveInt(argv, 'max-steps', config.goal.maxSteps);
  const maxModelCalls = readPositiveInt(argv, 'max-model-calls', config.goal.maxModelCalls);
  // 视觉开关优先级：--no-vision > --vision / GOAL_VISION=true > 自动（判据含 visual 且模型配齐）
  const noVision = hasFlag(argv, 'no-vision');
  const visionForced = hasFlag(argv, 'vision') || config.goal.vision;
  if (visionForced && config.vision.model === undefined) {
    throw new Error(
      '--vision 需要 VISION_MODEL_BASE_URL / VISION_MODEL_NAME / VISION_MODEL_API_KEY：请在 .env 里配齐（参考 .env.example）',
    );
  }

  // 决策模型先建好：配不全就立刻退出，不浪费一轮真机
  let currentStep: number | undefined;
  const llmTrace = createLlmTrace({ level: config.log.llmTrace, currentStep: () => currentStep });
  const inference = createInference(config.reasoning, {
    label: 'REASONING_MODEL',
    onCall: llmTrace.onCall,
  });
  const modelName = config.reasoning.model ?? 'REASONING_MODEL';

  const source = await readSource(argv, config.joyspace.cmd);
  const parseOptions = { client: inference, ref: source.ref };
  let goals: GoalSpec[];
  let requirements: Requirement[] = [];
  if (source.kind === 'goal') {
    goals = [await parseGoal(source.text, parseOptions)];
  } else {
    const parsed = await parseRequirements(source.text, parseOptions);
    goals = parsed.goals;
    requirements = parsed.requirements;
  }

  logger.info('目标：' + goals.length + ' 条（来源 ' + source.kind + '：' + source.ref + '）');
  goals.forEach((goal, index) => logger.info(describeGoal(index, goal)));

  const hasVisualCriteria = goals.some((goal) =>
    goal.successCriteria.some((criterion) => criterion.kind === 'visual'),
  );
  const autoVision = !noVision && !visionForced && hasVisualCriteria && config.vision.model !== undefined;
  const wantVision = !noVision && (visionForced || autoVision);
  if (autoVision) {
    logger.info('判据含视觉项，自动启用视觉判卷（--no-vision 可关；每张图一次调用，成本翻倍）');
  }

  if (hasFlag(argv, 'dry-run')) {
    const dir = join(config.run.runsDir, 'goal-' + Date.now());
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'goals.json'), JSON.stringify(goals, null, 2), 'utf8');
    if (requirements.length > 0) {
      await writeFile(join(dir, 'requirements.json'), JSON.stringify(requirements, null, 2), 'utf8');
    }
    logger.info('dry-run：只解析目标，不连设备 → ' + dir);
    return;
  }

  const device = createDevice('hdc', { hdcPath: config.hdc.path, timeoutMs: config.hdc.timeoutMs });
  const entries = await discoverDevices({
    hdcPath: config.hdc.path,
    timeoutMs: config.hdc.timeoutMs,
  });
  const choice = selectDevice({
    cli: readFlag(argv, 'device'),
    env: config.device.serial,
    entries,
  });
  await device.connect({ serial: choice.serial });
  logger.info('设备 ' + choice.serial + '（' + choice.source + ' / ' + (choice.transport ?? '?') + '）');

  const environment =
    envRequest === undefined
      ? undefined
      : await switchEnvironment(device, config.app, config.environment, envRequest);
  if (environment !== undefined) logger.info('环境：' + environment.netEnv);

  await openApp(device, config.app);
  logger.info('已启动 ' + config.app.bundleName + '（冷启动）');

  // 登录会话（docs/05 §3.9）：提前读，前置检查的「期望环境」优先取 --env，其次取上次登录环境
  const session = await readSession(config.session.dir, config.app.bundleName);

  const preflight = await runPreflight(
    device,
    {
      bundleName: config.app.bundleName,
      errorPatterns: config.judge.errorPatterns,
      loginMarkers: config.preflight.loginMarkers,
      expectedEnv: environment?.netEnv ?? session?.netEnv,
      envHostMarkers: config.preflight.envHostMarkers,
      envStrict: config.preflight.envStrict,
    },
    'goal',
  );

  const store = new FileStore(config.run.runsDir);
  const run = await store.createRun({ device: choice.serial, bundleName: config.app.bundleName });
  const trace = store.createTrace(run);
  llmTrace.attach(trace);
  const onEvent: TraceSink = (draft) => {
    trace.write(draft);
  };
  trace.write({
    kind: 'run.start',
    detail: 'runId=' + run.runId + ' device=' + choice.serial + ' bundle=' + config.app.bundleName,
  });
  trace.write({
    kind: 'preflight',
    ok: preflight.ok,
    detail: preflight.ok ? '通过' : preflight.reasons.join('；'),
  });
  await store.setPreflight(run, preflight);
  if (environment !== undefined) await store.setEnvironment(run, environment);

  if (session !== null) {
    const record = { pin: session.pin, netEnv: session.netEnv, loggedInAt: session.loggedInAt };
    if (environment !== undefined && environment.netEnv !== session.netEnv) {
      logger.warn(
        '会话：本次 --env ' + environment.netEnv + ' 与上次登录环境 ' + session.netEnv + ' 不一致：结论归属可能不对',
      );
    }
    await store.setSession(run, record);
  }

  for (const warning of preflight.warnings) logger.warn('前置检查告警：' + warning);
  if (!preflight.ok) {
    for (const reason of preflight.reasons) logger.error('前置检查未通过：' + reason);
    for (const tip of preflight.advice) logger.info('  建议：' + tip);
    const report = buildCoverageReport({
      runId: run.runId,
      bundleName: config.app.bundleName,
      source: { kind: source.kind, ref: source.ref },
      goals: blockedVerdicts(goals, '前置检查未通过：' + preflight.reasons.join('；')),
      requirements,
    });
    await store.saveCoverage(run, report);
    trace.write({ kind: 'run.end', ok: false, detail: 'preflight 未通过' });
    await store.finish(run, 'completed');
    logger.error('本轮不探索（coverage.json 里全部 blocked）');
    process.exitCode = 1;
    return;
  }
  logger.info('前置检查：通过');

  const netEnv = environment?.netEnv ?? session?.netEnv;
  // 测试环境放行（docs/05 §3.7）：production 与环境未知一律不放行；EXIT_TEXTS 永不参与
  const guard = planBlockTexts(config.explore, netEnv);
  if (guard.relaxed.length > 0) {
    logger.warn(
      '护栏放行（' +
        netEnv +
        '）：' +
        guard.relaxed.join(' / ') +
        ' —— 只对本次运行生效，production 仍禁止',
    );
    trace.write({ kind: 'guard.relax', detail: '环境 ' + netEnv + ' 放行：' + guard.relaxed.join(' / ') });
  }
  if (guard.unknown.length > 0) {
    logger.warn(
      'EXPLORE_RELAXED_TEXTS 未生效：' +
        guard.unknown.join(' / ') +
        ' 不在 EXPLORE_BLOCK_TEXTS 里（拼写或条目已删）',
    );
  }
  const memory = new MemoryStore(
    join(config.run.memoryDir, config.app.bundleName, netEnv ?? 'unknown'),
  );
  const snapshot: MemorySnapshot = await memory.load();
  logger.info(
    '记忆：' +
      Object.keys(snapshot.pages).length +
      ' 个页面 / ' +
      Object.keys(snapshot.deadEnds).length +
      ' 条死路 / ' +
      Object.keys(snapshot.goals).length +
      ' 条成功路径',
  );

  const vision: VisionJudge | undefined = wantVision
    ? createVisionJudge(
        createInference(config.vision, { label: 'VISION_MODEL', onCall: llmTrace.onCall }),
        {
          onError: (reason) => {
            trace.write({ kind: 'vision.fallback', detail: reason });
          },
        },
      )
    : undefined;

  const decider = createGoalDecider({
    inference,
    model: modelName,
    blockTexts: guard.blockTexts,
    exitTexts: config.explore.exitTexts,
    timeoutMs: config.explore.modelTimeoutMs,
  });
  const pagesDir = join(config.run.runsDir, run.runId, 'pages');
  const overlay = { dismissTexts: config.overlay.dismissTexts, keepTexts: [] };
  const verdicts: CoverageVerdict[] = [];

  for (const [index, goal] of goals.entries()) {
    if (index > 0) {
      // 每个目标独立冷启动：上一目标停在别的页面，直接接着走会把起点当证据
      await openApp(device, config.app);
    }
    trace.write({
      kind: 'goal.start',
      detail: goal.id + ' · ' + goal.objective + '（' + goal.source.kind + '）',
    });
    logger.info('目标 ' + (index + 1) + '/' + goals.length + '：' + goal.objective);

    let verdict: CoverageVerdict;
    try {
      const result = await runGoal(
        {
          device,
          store,
          run,
          bundleName: config.app.bundleName,
          decider,
          ...(vision === undefined ? {} : { vision }),
          trace,
          onEvent,
          overlay,
          errorPatterns: config.judge.errorPatterns,
          maxSteps,
          maxModelCalls,
          maxRecoveries: config.goal.maxRecoveries,
          relaunch: () => openApp(device, config.app),
          pagesDir,
          snapshot,
          onStep: (step) => {
            currentStep = step;
          },
        },
        goal,
        source.kind === 'prd' ? goal.id : undefined,
      );
      verdict = result.verdict;
      mergeMemory(snapshot, goal, result);
      const paths = await memory.save(snapshot);
      trace.write({ kind: 'memory.write', detail: paths.join(', ') });
      logger.info(
        '目标收尾：' +
          verdict.status +
          '（' +
          result.steps +
          ' 步 / 模型 ' +
          result.modelCalls +
          ' 次 / 页面 ' +
          result.pages +
          ' 个）',
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.error('目标 ' + goal.id + ' 中断：' + reason);
      verdict = {
        goalId: goal.id,
        objective: goal.objective,
        status: 'blocked',
        reason: '探索中断：' + reason,
        evidence: [],
        ...(source.kind === 'prd' ? { requirementId: goal.id } : {}),
      };
    }

    verdicts.push(verdict);
    trace.write({
      kind: 'goal.verdict',
      ok: verdict.status === 'verified',
      detail: verdict.status + ' · ' + verdict.reason,
    });
    await store.saveCoverage(
      run,
      buildCoverageReport({
        runId: run.runId,
        bundleName: config.app.bundleName,
        ...(netEnv === undefined ? {} : { netEnv }),
        source: { kind: source.kind, ref: source.ref },
        goals: verdicts,
        requirements,
      }),
    );
  }

  const report = buildCoverageReport({
    runId: run.runId,
    bundleName: config.app.bundleName,
    ...(netEnv === undefined ? {} : { netEnv }),
    source: { kind: source.kind, ref: source.ref },
    goals: verdicts,
    requirements,
  });
  const coveragePath = await store.saveCoverage(run, report);
  trace.write({ kind: 'run.end', ok: true, detail: 'goals=' + verdicts.length });
  await store.finish(run, 'completed');

  printCoverage(report);
  logger.info('覆盖报告：' + coveragePath);
  logger.info('运行目录：' + join(config.run.runsDir, run.runId));
  logger.info('运行日志：' + trace.filePath);

  if (verdicts.some((verdict) => verdict.status === 'blocked')) {
    logger.warn('存在 blocked 目标：到不了 / 判不了，先修环境或数据态再重跑（docs/05 §3.12）');
    process.exitCode = 1;
  }
}

/**
 * 把本轮的死路与成功路径并进记忆：失败只写 dead-ends（带 kind），成功才写 goals（docs/05 §3.11）。
 * 成功路径每步带 nextSignature / actionKey / result / observed / why：下一轮可以逐步校验、断点回退。
 */
function mergeMemory(snapshot: MemorySnapshot, goal: GoalSpec, result: GoalRunResult): void {
  const now = new Date().toISOString();
  for (const dead of result.deadEnds) {
    const existing = snapshot.deadEnds[dead.key];
    snapshot.deadEnds[dead.key] =
      existing === undefined
        ? {
            kind: dead.kind,
            reason: dead.reason,
            pageSignature: dead.pageSignature,
            seenAt: now,
            count: 1,
          }
        : {
            ...existing,
            kind: dead.kind,
            reason: dead.reason,
            seenAt: now,
            count: existing.count + 1,
          };
  }
  if (result.verdict.status === 'verified' && result.path.length > 0) {
    snapshot.goals[goalKey(goal.objective)] = {
      objective: goal.objective,
      path: result.path,
      achieved: true,
      evidence: result.verdict.evidence,
      at: now,
    };
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof InferenceConfigError) {
    logger.error('模型不可用，本轮 blocked（不降级成随机点击）：' + message);
  } else {
    logger.error(message);
  }
  process.exitCode = 1;
});

