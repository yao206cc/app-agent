/**
 * 阶段 3 演示入口：定点 → 计划 → 真机执行 → 存证（docs/08 §三）。
 *
 * 用法：
 *   npm run demo:run -- --points data/runs/prd-xxx/points.json
 *   npm run demo:run -- --points ... --goto 购物车 --goto-region bottom --limit 3
 *
 * 退出码：0 = 全部步骤执行完成；1 = 定点文件不合法 / 任一步失败。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfigFromEnv } from '../config/index.js';
import type { ElementSelector } from '../contracts/index.js';
import { discoverDevices, selectDevice } from '../device/discovery.js';
import { createDevice } from '../device/registry.js';
import { logger } from '../logger/index.js';
import { planPoints } from '../plan/index.js';
import { runSteps, type StepResult } from '../runner/index.js';
import { FileStore } from '../store/index.js';
import { parsePoints } from '../target/index.js';
import { openApp, tapByText } from './app-session.js';
import { readFlag } from './args.js';

const REGIONS = ['top', 'bottom', 'left', 'right', 'center'] as const;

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

  const goto = readFlag(argv, 'goto');
  if (goto !== undefined) {
    const target = await tapByText(device, goto, readRegion(argv));
    logger.info('导航：点击「' + goto + '」(' + target.x + ',' + target.y + ')');
  }

  const plan = planPoints(points);
  const store = new FileStore(config.run.runsDir);
  const run = await store.createRun({ device: choice.serial, bundleName: config.app.bundleName });
  await writeFile(
    join(config.run.runsDir, run.runId, 'plan.json'),
    JSON.stringify(plan, null, 2),
    'utf8',
  );
  logger.info('计划：' + plan.steps.length + ' 步 / ' + plan.groups.length + ' 条定点');

  const result = await runSteps(
    plan.steps,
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
    },
  );

  const done = new Set(result.steps.filter((step) => step.ok).map((step) => step.index));
  for (const group of plan.groups) {
    const ok = group.stepIndexes.filter((index) => done.has(index)).length;
    const mark = ok === group.stepIndexes.length ? '✔' : '✘';
    logger.info('定点 ' + group.pointId + '：' + ok + '/' + group.stepIndexes.length + ' 步完成 ' + mark);
  }

  logger.info('运行目录：' + config.run.runsDir + '/' + result.runId + '（status=' + result.status + '）');
  if (result.status !== 'completed') process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exitCode = 1;
});
