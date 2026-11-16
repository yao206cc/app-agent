/**
 * 阶段 3 演示入口：定点 → 计划 → 真机执行 → 存证（docs/08 §三）。
 *
 * 用法：
 *   npm run demo:run -- --points data/runs/prd-xxx/points.json
 *   npm run demo:run -- --points ... --goto 购物车 --goto-region bottom
 *   npm run demo:run -- --points ... --goto cart-edit-mode-label=编辑
 *
 * `--goto` 两种作用域：
 *   --goto <动作>            全局导航：所有定点之前执行一次（可重复，受 --goto-region 约束）
 *   --goto <pointId>=<动作>  定点导航：该定点之前执行（可重复，同一 id 按顺序执行，不受 region 约束）
 *
 * 动作三种写法：
 *   <文案>          按文案点击（默认，精确或包含匹配）
 *   key:back        按键（back / home）：跨页返回，页面上的箭头没有文案，只能按键
 *   tap:<x>,<y>     按坐标点击：给没有文案的元素兜底（如营销浮层右上角的关闭 X）
 *   scroll:top      滚回页面顶部（scroll:bottom 滚到底）：定点之间共享滚动位置，前一条滚过会影响后一条
 *
 * 起始状态：默认先 force-stop 再 launch（冷启动），起点固定为首页；`--warm` 跳过强杀，
 * 由调用方自己保证页面已经摆好（docs/05 §3.3.1）。
 *
 * 为什么定点导航不吃 --goto-region：全局导航通常点底部 tab（需要 region 区分同名标题），
 * 而定点导航点的是当前页面里的按钮（如右上角「编辑」），套 bottom 会直接找不到。
 *
 * 为什么要有 key / tap：文案匹配不到的元素（返回箭头、浮层关闭按钮）以前只能人工改 points.json，
 * 那是把「导航」混进「定点」，重跑一次就要改一次；导航归导航，定点保持 PRD 原样。
 *
 * 退出码：0 = 全部步骤执行完成；1 = 定点不合法 / 导航失败 / 任一步失败。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfigFromEnv, type AppConfig } from '../config/index.js';
import type { ElementSelector, Point, Step, TraceDraft, VerificationPoint } from '../contracts/index.js';
import { discoverDevices, selectDevice } from '../device/discovery.js';
import type { DevicePort } from '../device/port.js';
import { createDevice } from '../device/registry.js';
import { logger, setLogLevel } from '../logger/index.js';
import { planPoints } from '../plan/index.js';
import { runSteps, type StepResult } from '../runner/index.js';
import { matchSelector } from '../selector/index.js';
import { FileStore, StateStore, type DataStateEntry, type SessionRecord } from '../store/index.js';
import { parsePoints } from '../target/index.js';
import { openApp, tapByText } from './app-session.js';
import { readEnvironmentRequest, switchEnvironment } from './environment.js';
import { runPreflight } from './preflight/index.js';
import { readSession } from './session.js';
import { hasFlag, readFlag, readFlags } from './args.js';

const REGIONS = ['top', 'bottom', 'left', 'right', 'center'] as const;

const KEY_CODES = ['back', 'home'] as const;
/** 导航后等页面稳定：与 runner 的点击等待同源（实测切页 2~3s 才出内容）。 */
const NAV_SETTLE_MS = 3000;

/** 一次导航动作：文案点击 / 按键 / 坐标点击。 */
type NavStep =
  | { kind: 'text'; text: string }
  | { kind: 'key'; code: (typeof KEY_CODES)[number] }
  | { kind: 'tap'; point: Point }
  | { kind: 'scroll'; to: 'top' | 'bottom' };

interface Navigation {
  /** 全局导航：所有定点之前执行一次 */
  global: NavStep[];
  /** 定点导航：pointId -> 动作序列 */
  byPoint: Map<string, NavStep[]>;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 解析一个导航动作。写法不认识就报错，不猜。 */
function parseNavStep(raw: string): NavStep {
  if (raw.startsWith('key:')) {
    const code = raw.slice('key:'.length).trim();
    const hit = KEY_CODES.find((item) => item === code);
    if (hit === undefined) {
      throw new Error('导航 ' + raw + ' 不合法：key: 后面只能是 ' + KEY_CODES.join(' / '));
    }
    return { kind: 'key', code: hit };
  }
  if (raw === 'scroll:top' || raw === 'scroll:bottom') {
    return { kind: 'scroll', to: raw === 'scroll:top' ? 'top' : 'bottom' };
  }
  if (raw.startsWith('tap:')) {
    const parts = raw.slice('tap:'.length).split(',');
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (parts.length !== 2 || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) {
      throw new Error('导航 ' + raw + ' 不合法：坐标写法是 tap:<x>,<y>，x / y 必须是非负整数');
    }
    return { kind: 'tap', point: { x, y } };
  }
  return { kind: 'text', text: raw };
}

const NAV_SCROLL_SWIPES = 3;
/** 起止点占屏高比例：避开顶部标题与底部操作栏，手势才落得到列表上。 */
const NAV_SCROLL_NEAR_RATIO = 0.75;
const NAV_SCROLL_FAR_RATIO = 0.15;
/** 与 runner 的滚动时长同源：太快会被当 fling 甩过头。 */
const NAV_SCROLL_DURATION_MS = 2000;

/**
 * 滚到页面顶部 / 底部。
 *
 * 定点之间共享滚动位置：前一条定点 scroll 过，后一条的断言就落在「页面中间」，
 * 首屏元素找不到（2026-11-09 实测：全球购定点滚下去后，编辑态定点判成 fail）。
 * 固定滑 3 次（每次 60% 屏高）而不是「滑到不动为止」：次数确定，不会因为页面卡顿无限滑。
 */
async function scrollToEdge(device: DevicePort, to: 'top' | 'bottom'): Promise<void> {
  const layout = await device.layout();
  if (layout === null) throw new Error('拿不到布局树：无法按屏幕高度滚动');
  const bounds = layout.bounds;
  const height = bounds.bottom - bounds.top;
  const x = Math.round((bounds.left + bounds.right) / 2);
  const near = Math.round(bounds.top + height * NAV_SCROLL_NEAR_RATIO);
  const far = Math.round(bounds.top + height * NAV_SCROLL_FAR_RATIO);
  // 回顶部 = 手指往下滑；去底部 = 手指往上滑。
  const from: Point = { x, y: to === 'top' ? far : near };
  const toPoint: Point = { x, y: to === 'top' ? near : far };
  for (let index = 0; index < NAV_SCROLL_SWIPES; index += 1) {
    await device.swipe(from, toPoint, NAV_SCROLL_DURATION_MS);
    await sleep(NAV_SETTLE_MS);
  }
}

/** 执行一次导航动作。文案走 tapByText（自带等待），按键与坐标在这里补等待。 */
async function runNav(
  device: DevicePort,
  step: NavStep,
  region: ElementSelector['region'],
  label: string,
): Promise<void> {
  switch (step.kind) {
    case 'text': {
      const target = await tapByText(device, step.text, region);
      logger.info(label + '：点击「' + step.text + '」(' + target.x + ',' + target.y + ')');
      return;
    }
    case 'key': {
      await device.key(step.code);
      await sleep(NAV_SETTLE_MS);
      logger.info(label + '：按键 ' + step.code);
      return;
    }
    case 'tap': {
      await device.tap(step.point);
      await sleep(NAV_SETTLE_MS);
      logger.info(label + '：点击坐标 (' + step.point.x + ',' + step.point.y + ')');
      return;
    }
    case 'scroll': {
      await scrollToEdge(device, step.to);
      logger.info(label + '：滚到' + (step.to === 'top' ? '顶部' : '底部'));
      return;
    }
  }
}

function readLimit(argv: string[]): number | undefined {
  const raw = readFlag(argv, 'limit');
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error('--limit 必须是正整数，实际是 ' + raw);
  return value;
}

function readRegion(argv: string[]): ElementSelector['region'] {
  const raw = readFlag(argv, 'goto-region');
  if (raw === undefined) return undefined;
  const hit = REGIONS.find((item) => item === raw);
  if (hit === undefined) throw new Error('--goto-region 只能是 ' + REGIONS.join(' / ') + '，实际是 ' + raw);
  return hit;
}

function readNavigation(argv: string[]): Navigation {
  const global: NavStep[] = [];
  const byPoint = new Map<string, NavStep[]>();
  for (const raw of readFlags(argv, 'goto')) {
    const separator = raw.indexOf('=');
    if (separator === -1) {
      global.push(parseNavStep(raw));
      continue;
    }
    const pointId = raw.slice(0, separator).trim();
    const action = raw.slice(separator + 1).trim();
    if (pointId === '' || action === '') {
      throw new Error('--goto 的定点导航写法是 <pointId>=<动作>，实际是 ' + raw);
    }
    const list = byPoint.get(pointId) ?? [];
    list.push(parseNavStep(action));
    byPoint.set(pointId, list);
  }
  return { global, byPoint };
}

/**
 * 断言里出现的文案。
 *
 * 浮层含这些文案时说明浮层就是被测对象（例如「验证弹层里有没有这句话」），
 * 这时候关掉浮层等于把题目删了（docs/05 §3.3.2 保护规则）。
 */
function assertionTexts(point: VerificationPoint | undefined): string[] {
  if (point === undefined) return [];
  const texts: string[] = [];
  for (const assertion of point.assertions) {
    switch (assertion.kind) {
      case 'element-exists':
      case 'text-equals':
      case 'text-contains':
        if (assertion.selector.text !== undefined) texts.push(assertion.selector.text);
        break;
      default:
        break;
    }
  }
  return texts;
}

/**
 * 按知识库把 App 摆到定点要求的数据态（docs/05 §3.5）。
 *
 * 返回 null = 已就绪（或这条定点不需要数据态）；返回字符串 = 构造不了的原因，
 * 调用方记 stateBlocks 并跳过这条定点——判 blocked 而不是 fail：
 * 状态没摆对时断言必然不成立，判 fail 就是把「没跑到」说成「功能坏了」。
 */
/**
 * 构造后校验「真的到页了」（docs/05 §3.5）。
 *
 * 为什么需要：`aa start` 返回 `start ability successfully.` 只代表命令被接受。
 * 2026-11-10 实测两种静默失败——深链被设备端 shell 花括号展开时停在首页；
 * H5 参数无效时渲染「网络请求失败」。两种情况下断言都落在错的页面上，
 * 判 fail 就是把「没跑到」说成「功能坏了」。
 *
 * 返回 null = 到页（或条目没写 expectText）；返回字符串 = 没到页的原因。
 */
async function checkLanded(device: DevicePort, entry: DataStateEntry): Promise<string | null> {
  const expectText = entry.expectText;
  if (expectText === undefined) return null;
  const layout = await device.layout();
  if (layout === null) {
    return '数据态「' + entry.id + '」构造后拿不到布局树：无法确认是否到达「' + entry.page + '」';
  }
  if (matchSelector(layout, { text: expectText }).length > 0) return null;
  return (
    '数据态「' + entry.id + '」构造后没到目标页：布局树里没有「' + expectText +
    '」（期望页面「' + entry.page + '」）。命令可能成功但页面没换，检查深链 / H5 参数'
  );
}

async function applyDataState(
  device: DevicePort,
  app: AppConfig['app'],
  states: StateStore,
  point: VerificationPoint | undefined,
  runId: string,
): Promise<string | null> {
  const stateId = point?.dataState;
  if (stateId === undefined) return null;
  const entry = await states.find(stateId);
  if (entry === undefined) {
    return (
      '知识库里没有数据态「' + stateId + '」：先登记（npm run demo:state -- --set ' + stateId +
      ' --page <页面> --uri <深链>），文件 ' + states.filePath
    );
  }
  if (entry.how.kind === 'manual') {
    return '数据态「' + stateId + '」需要人工构造：' + entry.how.steps;
  }
  let deeplink: string;
  if (entry.how.kind === 'web') {
    if (app.webDeeplink === undefined) {
      return (
        '数据态「' + stateId + '」是 H5 页面（' + entry.how.url + '），但没配 APP_WEB_DEEPLINK：' +
        '请在 .env 里填 H5 深链模板（含 {url} 占位，参考 .env.example）'
      );
    }
    deeplink = app.webDeeplink.split('{url}').join(entry.how.url);
  } else {
    deeplink = entry.how.uri;
  }
  await device.launch(app.bundleName, app.ability, deeplink);
  await sleep(NAV_SETTLE_MS);
  const notLanded = await checkLanded(device, entry);
  if (notLanded !== null) return notLanded;
  await states.markVerified(stateId, runId);
  logger.info('[' + (point?.id ?? '?') + '] 已构造数据态「' + stateId + '」：' + deeplink);
  return null;
}

async function readPoints(path: string): Promise<unknown> {
  const raw = await readFile(path, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(path + ' 不是合法 JSON：' + reason);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const pointsPath = readFlag(argv, 'points');
  if (pointsPath === undefined) {
    throw new Error('用法：npm run demo:run -- --points <points.json>（先跑 npm run demo:prd）');
  }

  const config = loadConfigFromEnv();
  setLogLevel(config.log.level);
  // 环境切换参数在这里一次校验完：非法就在连设备之前退出，不浪费一轮真机（docs/05 §3.8）
  const envRequest = readEnvironmentRequest(argv, config.environment);
  const all = parsePoints(await readPoints(pointsPath));
  const limit = readLimit(argv);
  const points = limit === undefined ? all : all.slice(0, limit);
  logger.info('定点：' + points.length + ' 条（来自 ' + pointsPath + '）');

  const nav = readNavigation(argv);
  const region = readRegion(argv);
  const plan = planPoints(points);
  const known = new Set(plan.groups.map((group) => group.pointId));
  for (const pointId of nav.byPoint.keys()) {
    if (!known.has(pointId)) {
      throw new Error('--goto 指定的定点不存在：' + pointId + '（可选：' + [...known].join(' / ') + '）');
    }
  }
  const stepByIndex = new Map(plan.steps.map((step) => [step.index, step]));
  const pointById = new Map(points.map((point) => [point.id, point]));

  const device = createDevice('hdc', {
    hdcPath: config.hdc.path,
    timeoutMs: config.hdc.timeoutMs,
  });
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

  // 换环境：先把 netEnv / swimlane 投递给 App，再由下面的冷启动完成「重启」（docs/05 §3.8）。
  // --env 与 --warm 互斥（readEnvironmentRequest 已拦），所以这里必然走冷启动。
  const environment =
    envRequest === undefined
      ? undefined
      : await switchEnvironment(device, config.app, config.environment, envRequest);
  if (environment !== undefined) {
    const lane = environment.swimlane === undefined ? '' : '（泳道 ' + environment.swimlane + '）';
    logger.info('环境：' + environment.netEnv + lane);
  }

  // 默认冷启动：不强杀的话 aa start 会恢复上次停留的页面，起始状态不可复现（docs/05 §3.3.1）
  await openApp(device, config.app, { coldStart: !hasFlag(argv, 'warm') });
  logger.info('已启动 ' + config.app.bundleName);

  for (const step of nav.global) {
    await runNav(device, step, region, '全局导航');
  }

  // 登录会话（docs/05 §3.9）：只记 pin / 环境 / 时间，不记密码。
  // 提前读：前置检查的「期望环境」优先取 --env，其次取上次登录环境（docs/05 §3.6）。
  const session = await readSession(config.session.dir, config.app.bundleName);

  // 运行前置检查（docs/05 §3.6）：放在全局导航之后，才能检查「我的」这类页面上的登录态信号
  const preflight = hasFlag(argv, 'no-preflight')
    ? null
    : await runPreflight(
        device,
        {
          bundleName: config.app.bundleName,
          errorPatterns: config.judge.errorPatterns,
          loginMarkers: config.preflight.loginMarkers,
          expectedEnv: environment?.netEnv ?? session?.netEnv,
          envHostMarkers: config.preflight.envHostMarkers,
          envStrict: config.preflight.envStrict,
        },
        'point',
      );
  if (preflight !== null) {
    if (preflight.ok) {
      logger.info('前置检查：通过');
    } else {
      for (const reason of preflight.reasons) logger.error('前置检查未通过：' + reason);
    }
    for (const warning of preflight.warnings) logger.warn('前置检查告警：' + warning);
    if (!preflight.ok) {
      for (const tip of preflight.advice) logger.info('  建议：' + tip);
    }
  }

  const store = new FileStore(config.run.runsDir);
  const stateStore = new StateStore(config.run.statesDir, config.app.bundleName);
  const run = await store.createRun({ device: choice.serial, bundleName: config.app.bundleName });
  const trace = store.createTrace(run);
  trace.write({
    kind: 'run.start',
    detail: 'runId=' + run.runId + ' device=' + choice.serial + ' bundle=' + config.app.bundleName,
  });
  const onEvent = (draft: TraceDraft): void => {
    trace.write(draft);
  };
  await writeFile(
    join(config.run.runsDir, run.runId, 'plan.json'),
    JSON.stringify(plan, null, 2),
    'utf8',
  );
  logger.info('计划：' + plan.steps.length + ' 步 / ' + plan.groups.length + ' 条定点');

  if (preflight !== null) await store.setPreflight(run, preflight);
  if (environment !== undefined) await store.setEnvironment(run, environment);

  // 环境不一致只提示不阻断：换环境本身不影响定点执行，影响的是结论归属。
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

  const done = new Set<number>();
  let failed = false;
  const preflightPassed = preflight === null || preflight.ok;
  if (!preflightPassed) {
    logger.error('前置检查未通过：本轮不执行任何定点（judge 会判 blocked，不是 fail）');
  }

  try {
    for (const group of preflightPassed ? plan.groups : []) {
      const point = pointById.get(group.pointId);
      const blockedReason = await applyDataState(device, config.app, stateStore, point, run.runId);
      if (blockedReason !== null) {
        await store.blockState(run, {
          pointId: group.pointId,
          stateId: point?.dataState ?? '?',
          reason: blockedReason,
        });
        logger.error('[' + group.pointId + '] 跳过（数据态）：' + blockedReason);
        continue;
      }
      for (const step of nav.byPoint.get(group.pointId) ?? []) {
        const label = '[' + group.pointId + '] 导航';
        const startedAt = Date.now();
        try {
          await runNav(device, step, undefined, label);
          trace.write({ kind: 'action', action: label, ok: true, ms: Date.now() - startedAt });
        } catch (error) {
          trace.write({
            kind: 'action',
            action: label,
            ok: false,
            ms: Date.now() - startedAt,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      }

      const steps: Step[] = [];
      for (const index of group.stepIndexes) {
        const step = stepByIndex.get(index);
        if (step === undefined) throw new Error('计划不一致：找不到步骤 ' + index);
        steps.push(step);
      }

      const result = await runSteps(
        steps,
        { run, device, store },
        {
          onStep: (stepResult: StepResult) => {
            const mark = stepResult.ok ? '✔' : '✘';
            const path = stepResult.artifacts?.screenshotPath ?? '';
            logger.info(
              '[' + stepResult.index + '/' + plan.steps.length + '] ' + stepResult.intent + ' → ' + path + ' ' + mark,
            );
            if (!stepResult.ok) logger.error('步骤失败：' + (stepResult.error ?? '未知错误'));
            for (const note of stepResult.notes ?? []) logger.info('    ' + note);
          },
          finishRun: false,
          onEvent,
          overlay: {
            dismissTexts: config.overlay.dismissTexts,
            keepTexts: assertionTexts(pointById.get(group.pointId)),
          },
        },
      );
      for (const stepResult of result.steps) {
        if (stepResult.ok) done.add(stepResult.index);
      }
      if (result.status !== 'completed') {
        failed = true;
        break;
      }
    }
  } catch (error) {
    // 导航失败这类异常发生在 runSteps 之外：必须自己收尾，否则 run.json 永远停在 running
    trace.write({
      kind: 'run.end',
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
    await store.finish(run, 'failed');
    throw error;
  }

  if (!failed) {
    trace.write({ kind: 'run.end', ok: true, detail: 'completed' });
    await store.finish(run, 'completed');
  }

  for (const group of preflightPassed ? plan.groups : []) {
    const ok = group.stepIndexes.filter((index) => done.has(index)).length;
    const mark = ok === group.stepIndexes.length ? '✔' : '✘';
    logger.info('定点 ' + group.pointId + '：' + ok + '/' + group.stepIndexes.length + ' 步完成 ' + mark);
  }

  const status = failed ? 'failed' : 'completed';
  logger.info('运行目录：' + config.run.runsDir + '/' + run.runId + '（status=' + status + '）');
  if (failed) process.exitCode = 1;
  // 前置检查没过：本轮没有产出任何结论，脚本调用方必须能感知（不是「跑完了」）
  if (preflight !== null && !preflight.ok) process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exitCode = 1;
});
