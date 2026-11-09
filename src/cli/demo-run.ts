/**
 * 阶段 3 演示入口：定点 → 计划 → 真机执行 → 存证（docs/08 §三）。
 *
 * 用法：
 *   npm run demo:run -- --points data/runs/prd-xxx/points.json
 *   npm run demo:run -- --points ... --goto 购物车 --goto-region bottom
 *   npm run demo:run -- --points ... --goto cart-edit-mode-label=编辑
 *
 * `--goto` 两种写法：
 *   --goto <文案>            全局导航：所有定点之前执行一次（可重复，受 --goto-region 约束）
 *   --goto <pointId>=<文案>  定点导航：该定点之前执行（可重复，同一 id 按顺序执行，不受 region 约束）
 *
 * 为什么定点导航不吃 --goto-region：全局导航通常点底部 tab（需要 region 区分同名标题），
 * 而定点导航点的是当前页面里的按钮（如右上角「编辑」），套 bottom 会直接找不到。
 *
 * 退出码：0 = 全部步骤执行完成；1 = 定点不合法 / 导航失败 / 任一步失败。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfigFromEnv } from '../config/index.js';
import type { ElementSelector, Step } from '../contracts/index.js';
import { discoverDevices, selectDevice } from '../device/discovery.js';
import { createDevice } from '../device/registry.js';
import { logger } from '../logger/index.js';
import { planPoints } from '../plan/index.js';
import { runSteps, type StepResult } from '../runner/index.js';
import { FileStore } from '../store/index.js';
import { parsePoints } from '../target/index.js';
import { openApp, tapByText } from './app-session.js';
import { readFlag, readFlags } from './args.js';

const REGIONS = ['top', 'bottom', 'left', 'right', 'center'] as const;

interface Navigation {
  /** 全局导航：所有定点之前执行一次 */
  global: string[];
  /** 定点导航：pointId -> 文案序列 */
  byPoint: Map<string, string[]>;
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
  const global: string[] = [];
  const byPoint = new Map<string, string[]>();
  for (const raw of readFlags(argv, 'goto')) {
    const separator = raw.indexOf('=');
    if (separator === -1) {
      global.push(raw);
      continue;
    }
    const pointId = raw.slice(0, separator).trim();
    const text = raw.slice(separator + 1).trim();
    if (pointId === '' || text === '') {
      throw new Error('--goto 的定点导航写法是 <pointId>=<文案>，实际是 ' + raw);
    }
    const list = byPoint.get(pointId) ?? [];
    list.push(text);
    byPoint.set(pointId, list);
  }
  return { global, byPoint };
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

  await openApp(device, config.app);
  logger.info('已启动 ' + config.app.bundleName);

  for (const text of nav.global) {
    const target = await tapByText(device, text, region);
    logger.info('全局导航：点击「' + text + '」(' + target.x + ',' + target.y + ')');
  }

  const store = new FileStore(config.run.runsDir);
  const run = await store.createRun({ device: choice.serial, bundleName: config.app.bundleName });
  await writeFile(
    join(config.run.runsDir, run.runId, 'plan.json'),
    JSON.stringify(plan, null, 2),
    'utf8',
  );
  logger.info('计划：' + plan.steps.length + ' 步 / ' + plan.groups.length + ' 条定点');

  const done = new Set<number>();
  let failed = false;

  try {
    for (const group of plan.groups) {
      for (const text of nav.byPoint.get(group.pointId) ?? []) {
        const target = await tapByText(device, text);
        logger.info('[' + group.pointId + '] 导航：点击「' + text + '」(' + target.x + ',' + target.y + ')');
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
          },
          finishRun: false,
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
    await store.finish(run, 'failed');
    throw error;
  }

  if (!failed) await store.finish(run, 'completed');

  for (const group of plan.groups) {
    const ok = group.stepIndexes.filter((index) => done.has(index)).length;
    const mark = ok === group.stepIndexes.length ? '✔' : '✘';
    logger.info('定点 ' + group.pointId + '：' + ok + '/' + group.stepIndexes.length + ' 步完成 ' + mark);
  }

  const status = failed ? 'failed' : 'completed';
  logger.info('运行目录：' + config.run.runsDir + '/' + run.runId + '（status=' + status + '）');
  if (failed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exitCode = 1;
});
