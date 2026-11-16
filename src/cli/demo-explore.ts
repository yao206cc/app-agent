/**
 * 阶段 6 入口：好奇心探索（docs/05 §3.7 / docs/08 阶段 6）。
 *
 * 用法：
 *   npm run demo:explore -- --env uat
 *   npm run demo:explore -- --env uat --max-steps 10
 *   npm run demo:explore -- --replay run-20261110-223133-749
 *
 * 与 demo:run 的分工：定点路径有预期、零 LLM；探索没有预期，模型只出候选，
 * 白名单 / 禁止文案 / 重复守卫由 explore 包的确定性代码把关（docs/07 准则 1）。
 *
 * 退出码：0 = 探索正常收尾（发现异常也算正常收尾）；1 = blocked / failed
 * （模型不可用、前置检查未过、某一步执行失败）。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfigFromEnv } from '../config/index.js';
import type {
  ExploreAnomaly,
  ExploreDecision,
  ExploreSummary,
  PlannedAction,
  TraceSink,
} from '../contracts/index.js';
import { discoverDevices, selectDevice } from '../device/discovery.js';
import type { DevicePort } from '../device/port.js';
import { createDevice } from '../device/registry.js';
import {
  actionKeyOf,
  createInventory,
  createModelDecider,
  createReplayDecider,
  decideStep,
  NoCandidateError,
  type Decider,
  type DecideInput,
  type ExploreHistoryEntry,
  type ExploreObservation,
  type InventoryBuilder,
} from '../explore/index.js';
import { createInference, InferenceConfigError } from '../inference/index.js';
import { logger, setLogLevel } from '../logger/index.js';
import { signatureOf } from '../perception/index.js';
import { describeAction, planAction } from '../plan/index.js';
import { runSteps } from '../runner/index.js';
import { FileStore, type RunRecord, type SessionRecord } from '../store/index.js';
import { openApp } from './app-session.js';
import { recoverInApp } from './app-guard.js';
import { readFlag } from './args.js';
import { planBlockTexts, readEnvironmentRequest, switchEnvironment } from './environment.js';
import { readDecisions } from './explore-replay.js';
import { runPreflight } from './preflight/index.js';
import { readSession } from './session.js';
import { createLlmTrace } from './llm-trace.js';

/** 探索动作的 intent 前缀：证据目录里一眼看出这是探索动作，不是定点断言。 */
const INTENT_PREFIX = '探索：';
/** 本页没有新动作时的离开方式（docs/05 §3.7 重复守卫第 4 条）。 */
const BACK_ACTION: PlannedAction = { type: 'key', code: 'back' };
/** 起点页面的步号：0 = 还没执行任何动作。 */
const START_STEP = 0;

async function observe(device: DevicePort): Promise<ExploreObservation> {
  const layout = await device.layout();
  return { signature: signatureOf(layout), layout };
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

/** 本页已试过的动作键集合：按页面指纹分开记，回到同一页时仍然生效。 */
function triedSetOf(map: Map<string, Set<string>>, signature: string): Set<string> {
  const existing = map.get(signature);
  if (existing !== undefined) return existing;
  const created = new Set<string>();
  map.set(signature, created);
  return created;
}

/**
 * 起点页面的证据：runSteps 只拍「动作之后」，起点没有前一步，只能自己拍一张。
 * 落在 pages/ 而不是 step-000/：它不是某次动作的证据，别和步骤目录混在一起。
 */
async function capturePageShot(
  device: DevicePort,
  pagesDir: string,
  signature: string,
): Promise<string> {
  const path = join(pagesDir, 'page-' + signature.slice(0, 8) + '.png');
  await writeFile(path, await device.screenshot());
  return path;
}

/** 记一次页面观测；首次见到且命中错误文案时顺手登记 error-text 异常。 */
async function recordPage(
  inventory: InventoryBuilder,
  observation: ExploreObservation,
  stepIndex: number,
  errorPatterns: string[],
  screenshotPath: string | undefined,
  onAnomaly?: (anomaly: ExploreAnomaly) => void,
): Promise<void> {
  const page = inventory.recordPage({
    signature: observation.signature,
    stepIndex,
    layout: observation.layout,
    errorPatterns,
    screenshotPath,
  });
  if (page.visits > 1 || page.errorTexts.length === 0) return;
  const anomaly: ExploreAnomaly = {
    kind: 'error-text',
    stepIndex,
    detail: '页面「' + (page.title ?? page.signature) + '」命中错误文案：' + page.errorTexts.join(' / '),
  };
  inventory.recordAnomaly(anomaly);
  onAnomaly?.(anomaly);
}

interface ExecutedStep {
  next: ExploreObservation;
  screenshotPath?: string;
  unstable: boolean;
}

/**
 * 一次受控出界（docs/05 §3.7）：模型可以走完「选图 → 确认 → 返回」，但只走最短路径。
 * 出界期间系统页面不进页面清单；预算耗尽 / 没有合规动作就立刻回退。
 */
interface ExcursionState {
  /** 前台包名（系统相册 / 选择器 / 浏览器…） */
  packageName: string;
  /** 本次出界已经走了几步 */
  steps: number;
  /** 本次出界已经点了几张图（受 EXPLORE_OFF_APP_MAX_PICKS 限制） */
  picks: number;
  /** 触发这次出界的动作键：回到 App 后记进 spent，不再重复进 */
  triggerKey: string;
  /** 出界发生在第几步（写进 left-app 异常） */
  enteredAtStep: number;
}

/** 执行一步并观测落点。失败直接抛错：探索不容忍「点了但不知道结果」。 */
async function executeStep(
  device: DevicePort,
  store: FileStore,
  run: RunRecord,
  index: number,
  intent: string,
  action: PlannedAction,
  overlay: { dismissTexts: string[]; keepTexts: string[] },
  onEvent?: TraceSink,
): Promise<ExecutedStep> {
  const step = planAction(index, INTENT_PREFIX + intent, action);
  const result = await runSteps(
    [step],
    { run, device, store },
    onEvent === undefined ? { finishRun: false, overlay } : { finishRun: false, overlay, onEvent },
  );
  const stepResult = result.steps[0];
  if (stepResult === undefined) throw new Error('执行结果为空：runSteps 没返回这一步（不应发生）');
  if (!stepResult.ok) {
    throw new Error('第 ' + index + ' 步执行失败：' + (stepResult.error ?? '未知错误'));
  }
  const next = await observe(device);
  const executed: ExecutedStep = { next, unstable: stepResult.artifacts?.unstable === true };
  if (stepResult.artifacts !== undefined) executed.screenshotPath = stepResult.artifacts.screenshotPath;
  return executed;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfigFromEnv();
  setLogLevel(config.log.level);
  const envRequest = readEnvironmentRequest(argv, config.environment);
  const replayId = readFlag(argv, 'replay');
  const maxSteps = readPositiveInt(argv, 'max-steps', config.explore.maxSteps);

  // 护栏先校验：没有禁止文案就不许探索（docs/05 §3.7 校验第 2 条）
  if (config.explore.blockTexts.length === 0) {
    throw new Error(
      '缺少 EXPLORE_BLOCK_TEXTS：探索会点页面上的任何按钮，不允许无护栏运行（参考 .env.example，docs/05 §3.7）',
    );
  }

  // 测试环境放行（docs/05 §3.7）：先读会话，环境未知时一律不放行
  const session = await readSession(config.session.dir, config.app.bundleName);
  const netEnv = envRequest?.netEnv ?? session?.netEnv;
  const guard = planBlockTexts(config.explore, netEnv);
  if (guard.relaxed.length > 0) {
    logger.warn(
      '护栏放行（' +
        netEnv +
        '）：' +
        guard.relaxed.join(' / ') +
        ' —— 只对本次运行生效，production 仍禁止',
    );
  }
  if (guard.unknown.length > 0) {
    logger.warn(
      'EXPLORE_RELAXED_TEXTS 未生效：' +
        guard.unknown.join(' / ') +
        ' 不在 EXPLORE_BLOCK_TEXTS 里（拼写或条目已删）',
    );
  }

  // 决策来源在连设备之前建好：模型配不全就立刻退出，不浪费一轮真机
  // 模型对话打印在 run 建好前就要可用：先只打控制台，attach 之后再落 trace
  const llmTrace = createLlmTrace({ level: config.log.llmTrace, currentStep: () => stepIndex });
  let decider: Decider;
  let replayByStep: Map<number, ExploreDecision> | undefined;
  let replayLastStep: number | undefined;
  if (replayId !== undefined) {
    const decisions = await readDecisions(join(config.run.runsDir, replayId));
    decider = createReplayDecider(decisions);
    replayByStep = new Map(decisions.map((decision) => [decision.stepIndex, decision]));
    replayLastStep = Math.max(...decisions.map((decision) => decision.stepIndex));
    logger.info('重放 ' + replayId + '：' + decisions.length + ' 步决策，不调模型');
  } else {
    const inference = createInference(config.reasoning, {
      label: 'REASONING_MODEL',
      onCall: llmTrace.onCall,
    });
    // createInference 已校验 model 必填，这里只是把可选类型收窄
    const modelName = config.reasoning.model ?? 'REASONING_MODEL';
    decider = createModelDecider({
      inference,
      model: modelName,
      blockTexts: guard.blockTexts,
      exitTexts: config.explore.exitTexts,
      timeoutMs: config.explore.modelTimeoutMs,
    });
    logger.info(
      '决策模型 ' + modelName + '：上限 ' + maxSteps + ' 步 / ' + config.explore.maxModelCalls + ' 次调用',
    );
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

  const preflight = await runPreflight(
    device,
    {
      bundleName: config.app.bundleName,
      errorPatterns: config.judge.errorPatterns,
      loginMarkers: config.preflight.loginMarkers,
      expectedEnv: netEnv,
      envHostMarkers: config.preflight.envHostMarkers,
      envStrict: config.preflight.envStrict,
    },
    'explore',
  );

  const store = new FileStore(config.run.runsDir);
  const run = await store.createRun({ device: choice.serial, bundleName: config.app.bundleName });
  const trace = store.createTrace(run);
  if (guard.relaxed.length > 0) {
    trace.write({ kind: 'guard.relax', detail: '环境 ' + netEnv + ' 放行：' + guard.relaxed.join(' / ') });
  }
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
    const record: SessionRecord = {
      pin: session.pin,
      netEnv: session.netEnv,
      loggedInAt: session.loggedInAt,
    };
    if (environment !== undefined && environment.netEnv !== session.netEnv) {
      record.mismatch =
        '本次 --env ' + environment.netEnv + ' 与上次登录环境 ' + session.netEnv + ' 不一致：结论归属可能不对';
      logger.warn('会话：' + record.mismatch);
    }
    await store.setSession(run, record);
  }

  for (const warning of preflight.warnings) logger.warn('前置检查告警：' + warning);
  if (!preflight.ok) {
    for (const reason of preflight.reasons) logger.error('前置检查未通过：' + reason);
    for (const tip of preflight.advice) logger.info('  建议：' + tip);
    await store.finish(run, 'completed');
    logger.error('本轮不探索（run.json 的 preflight.ok=false 即 blocked）');
    process.exitCode = 1;
    return;
  }
  logger.info('前置检查：通过');

  const inventory = createInventory(run.runId);
  /** 记异常：既进 pages.json，也进 trace（docs/05 §3.10） */
  const recordAnomaly = (anomaly: ExploreAnomaly): void => {
    inventory.recordAnomaly(anomaly);
    trace.write({
      kind: 'anomaly',
      step: anomaly.stepIndex,
      anomaly: anomaly.kind,
      detail: anomaly.detail,
    });
  };
  const history: ExploreHistoryEntry[] = [];
  const triedByPage = new Map<string, Set<string>>();
  /** 触发过受控出界的入口：回到 App 后不再重复进（模型对「点进去过」没有记忆） */
  const spent = new Set<string>();
  const pagesDir = join(config.run.runsDir, run.runId, 'pages');
  await mkdir(pagesDir, { recursive: true });

  const overlay = { dismissTexts: config.overlay.dismissTexts, keepTexts: [] };
  const errorPatterns = config.judge.errorPatterns;

  let stepIndex = 1;
  let modelCalls = 0;
  let stopReason: ExploreSummary['stopReason'] = 'max-steps';
  let observation: ExploreObservation | null = null;
  let lastActionKey: string | undefined;
  let excursion: ExcursionState | null = null;
  let offAppSteps = 0;
  let excursions = 0;

  /** 受控出界收尾：拉回被测 App、记一条 left-app、把触发入口记进 spent（docs/05 §3.7）。 */
  const forceBack = async (reason: string): Promise<void> => {
    const current = excursion;
    if (current === null) return;
    const recovered = await recoverInApp(device, {
      bundleName: config.app.bundleName,
      ability: config.app.ability,
    });
    if (!recovered.ok) throw new Error('出界无法回退：' + (recovered.detail ?? '未知原因'));
    recordAnomaly({
      kind: 'left-app',
      stepIndex: current.enteredAtStep,
      detail:
        '受控子流程：前台变成 ' +
        current.packageName +
        '，' +
        reason +
        '，已用 ' +
        (recovered.recoveredBy ?? '?') +
        ' 回到被测 App（触发 ' +
        current.triggerKey +
        '，共 ' +
        current.steps +
        ' 步）',
    });
    spent.add(current.triggerKey);
    excursion = null;
    trace.write({
      kind: 'offapp.exit',
      step: stepIndex,
      detail: '已回到被测 App（' + (recovered.recoveredBy ?? '?') + '）',
    });
    const next = await observe(device);
    observation = next;
    await recordPage(
      inventory,
      next,
      stepIndex,
      errorPatterns,
      await capturePageShot(device, pagesDir, next.signature),
      recordAnomaly,
    );
  };

  try {
    observation = await observe(device);
    if (observation.layout === null) {
      throw new Error('拿不到布局树：探索没有输入（设备掉线，或 App 不在前台）');
    }
    await recordPage(
      inventory,
      observation,
      START_STEP,
      errorPatterns,
      await capturePageShot(device, pagesDir, observation.signature),
      recordAnomaly,
    );

    // 收尾条件全在循环体内（预算 / 重放耗尽 / 无路可走），所以不写循环条件
    for (;;) {
      if (replayLastStep !== undefined && stepIndex > replayLastStep) {
        stopReason = 'replay-done';
        break;
      }
      if (stepIndex > maxSteps) {
        stopReason = 'max-steps';
        break;
      }
      if (replayByStep === undefined && modelCalls >= config.explore.maxModelCalls) {
        stopReason = 'max-model-calls';
        break;
      }

      // 前台校验放在决策之前：出界期间拿到的布局树属于别的 App，不能当探索页面（docs/05 §3.7）
      const foreground = await device.foreground();
      if (foreground === null && excursion !== null) {
        // 读不到前台信息时不能假装「已经回来了」：按回退处理，宁可少走一步
        await forceBack('读不到前台信息');
        continue;
      }

      if (foreground !== null && foreground.bundleId !== config.app.bundleName) {
        // ---- 受控出界：允许「选完就回来」的子流程，但只走最短路径 ----
        if (excursion === null) {
          excursion = {
            packageName: foreground.bundleId,
            steps: 0,
            picks: 0,
            triggerKey: lastActionKey ?? '(起点)',
            enteredAtStep: Math.max(START_STEP, stepIndex - 1),
          };
          excursions += 1;
          trace.write({
            kind: 'offapp.enter',
            step: stepIndex,
            detail: '前台变成 ' + excursion.packageName + '（触发 ' + excursion.triggerKey + '）',
          });
          logger.warn(
            '受控出界：前台是 ' +
              excursion.packageName +
              '（触发 ' +
              excursion.triggerKey +
              '），最多 ' +
              config.explore.maxOffAppSteps +
              ' 步',
          );
        }
        if (offAppSteps >= config.explore.maxOffAppTotal) {
          await forceBack('本轮出界步数已达上限 ' + config.explore.maxOffAppTotal);
          continue;
        }
        excursion.steps += 1;
        offAppSteps += 1;
        if (excursion.steps > config.explore.maxOffAppSteps) {
          await forceBack('本次出界步数已达上限 ' + config.explore.maxOffAppSteps);
          continue;
        }

        // 重放不重放出界子流程：直接回退，避免把 App 页面的动作套到系统页面上
        if (replayByStep !== undefined) {
          await forceBack('重放模式不重放出界子流程');
          continue;
        }

        // 系统页面只喂模型做「选图 / 确认 / 返回」，不进页面清单
        const offAppObservation = await observe(device);
        if (offAppObservation.layout === null) {
          await forceBack('拿不到系统页面布局');
          continue;
        }
        const offAppTried = triedSetOf(triedByPage, offAppObservation.signature);
        const offAppInput: DecideInput = {
          stepIndex,
          observation: offAppObservation,
          history,
          tried: [...offAppTried],
          offApp: {
            packageName: excursion.packageName,
            steps: excursion.steps,
            maxSteps: config.explore.maxOffAppSteps,
            allowTexts: config.explore.offAppAllowTexts,
            denyTexts: config.explore.offAppDenyTexts,
            allowImageTap: excursion.picks < config.explore.offAppMaxPicks,
          },
        };

        let offAppDecision: ExploreDecision | null;
        try {
          offAppDecision = await decideStep(decider, offAppInput, offAppTried);
        } catch (error) {
          if (error instanceof NoCandidateError) {
            await forceBack('没有合规动作（' + error.message + '）');
            continue;
          }
          throw error;
        }
        modelCalls += 1;
        if (offAppDecision === null) {
          await forceBack('合规候选都试过');
          continue;
        }

        offAppDecision.offApp = true;
        const offAppIntent = '出界子流程：' + describeAction(offAppDecision.chosen);
        const offAppPath = await store.saveOffAppDecision(run, offAppDecision);
        logger.info(
          '第 ' +
            stepIndex +
            ' 步（出界 ' +
            excursion.steps +
            '/' +
            config.explore.maxOffAppSteps +
            '）：' +
            offAppIntent +
            ' → ' +
            offAppPath,
        );

        const offAppExecuted = await executeStep(
          device,
          store,
          run,
          stepIndex,
          offAppIntent,
          offAppDecision.chosen,
          overlay,
          onEvent,
        );
        const offAppKey = actionKeyOf(offAppDecision.chosen);
        offAppTried.add(offAppKey);
        history.push({
          stepIndex,
          pageSignature: offAppObservation.signature,
          actionKey: offAppKey,
          nextSignature: offAppExecuted.next.signature,
        });
        if (offAppDecision.chosen.type === 'tap') excursion.picks += 1;
        stepIndex += 1;
        continue;
      }

      // ---- 在 App 内：正常探索 ----
      if (excursion !== null) {
        // 自己回来了（模型点了返回 / 选择器确认后自动返回）：正常收尾
        const finished = excursion;
        recordAnomaly({
          kind: 'left-app',
          stepIndex: finished.enteredAtStep,
          detail:
            '受控子流程：前台变成 ' +
            finished.packageName +
            '，' +
            finished.steps +
            ' 步后回到被测 App（触发 ' +
            finished.triggerKey +
            '）',
        });
        spent.add(finished.triggerKey);
        excursion = null;
        trace.write({
          kind: 'offapp.exit',
          step: stepIndex,
          detail: '模型自行回到被测 App（' + finished.steps + ' 步）',
        });
        observation = await observe(device);
        await recordPage(
          inventory,
          observation,
          stepIndex,
          errorPatterns,
          await capturePageShot(device, pagesDir, observation.signature),
          recordAnomaly,
        );
        continue;
      }

      const tried = triedSetOf(triedByPage, observation.signature);
      // 触发过出界的入口不再选：模型对「点进去过」没有记忆，靠确定性集合兜住
      const blocked = new Set<string>([...tried, ...spent]);
      // 重放时这一步没有决策文件 = 当时本页已无新动作，按同样的方式离开
      const skipped = replayByStep !== undefined && !replayByStep.has(stepIndex);
      const decision = skipped
        ? null
        : await decideStep(decider, { stepIndex, observation, history, tried: [...blocked] }, blocked);
      if (replayByStep === undefined) modelCalls += 1;

      const action = decision === null ? BACK_ACTION : decision.chosen;
      const intent = decision === null ? '本页已无新动作，回上一页' : describeAction(decision.chosen);
      if (decision !== null) {
        const path = await store.saveDecision(run, decision);
        logger.info(
          '第 ' + stepIndex + ' 步决策：' + intent + '（候选 ' + decision.candidates.length + ' 条）→ ' + path,
        );
        if (decision.pageMismatch === true) {
          logger.warn('第 ' + stepIndex + ' 步：页面指纹与记录不一致，但目标仍在（按记录的动作执行）');
        }
      } else {
        logger.info('第 ' + stepIndex + ' 步：本页已无新动作，按返回键离开');
      }

      const executed = await executeStep(device, store, run, stepIndex, intent, action, overlay, onEvent);
      const actionKey = actionKeyOf(action);
      lastActionKey = actionKey;
      history.push({
        stepIndex,
        pageSignature: observation.signature,
        actionKey,
        nextSignature: executed.next.signature,
      });
      tried.add(actionKey);

      if (executed.unstable) {
        recordAnomaly({
          kind: 'unstable',
          stepIndex,
          detail: '取证期间页面仍在变化（3 轮布局树签名不一致）',
        });
      }
      const samePage = executed.next.signature === observation.signature;
      if (samePage) {
        recordAnomaly({
          kind: 'no-change',
          stepIndex,
          detail: '动作「' + actionKey + '」执行成功但页面没变',
        });
      }
      await recordPage(
        inventory,
        executed.next,
        stepIndex,
        errorPatterns,
        executed.screenshotPath,
        recordAnomaly,
      );

      observation = executed.next;
      stepIndex += 1;

      if (decision === null && samePage) {
        stopReason = 'exhausted';
        break;
      }
    }

    // 收尾时仍在出界：先拉回来，别把设备留在系统应用里
    if (excursion !== null) await forceBack('探索收尾');
  } catch (error) {
    // 决策失败 / 执行失败：把已经攒到的页面清单落盘，再让 run 停在 failed
    trace.write({
      kind: 'run.end',
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
    await store.saveInventory(run, inventory.toJson());
    await store.finish(run, 'failed');
    throw error;
  }

  const summary: ExploreSummary = { stopReason, steps: stepIndex - 1, modelCalls };
  if (replayId !== undefined) summary.replayedFrom = replayId;
  if (offAppSteps > 0) {
    summary.offAppSteps = offAppSteps;
    summary.excursions = excursions;
  }
  const pagesPath = await store.saveInventory(run, inventory.toJson());
  await store.setExplore(run, summary);
  trace.write({ kind: 'run.end', ok: true, detail: 'stopReason=' + stopReason });
  await store.finish(run, 'completed');

  const result = inventory.toJson();
  logger.info(
    '探索收尾：' +
      stopReason +
      '（' +
      summary.steps +
      ' 步 / 模型调用 ' +
      modelCalls +
      (offAppSteps > 0 ? ' / 受控出界 ' + offAppSteps + ' 步（' + excursions + ' 次）' : '') +
      '）',
  );
  logger.info(
    '页面清单：' + result.pages.length + ' 个页面 / 异常 ' + result.anomalies.length + ' 条 → ' + pagesPath,
  );
  for (const anomaly of result.anomalies) {
    logger.warn('异常[' + anomaly.kind + '] 第 ' + anomaly.stepIndex + ' 步：' + anomaly.detail);
  }
  logger.info('运行目录：' + join(config.run.runsDir, run.runId));
  logger.info('运行日志：' + trace.filePath);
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

