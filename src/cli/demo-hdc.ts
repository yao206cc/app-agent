/**
 * 阶段 1 演示入口：连接 → 启动 → 截图 → 点击 → 再截图（docs/08 §三 阶段 1）。
 *
 * 为什么 launch 不放进 runner：点击坐标依赖「启动后」的布局树，
 * 必须先探测再构造步骤；runner 只负责执行已确定的步骤序列。
 */
import { loadConfigFromEnv } from '../config/index.js';
import { logger } from '../logger/index.js';
import { discoverDevices, selectDevice } from '../device/discovery.js';
import { createDevice } from '../device/registry.js';
import { findElementCenter } from '../perception/index.js';
import { runSteps, type Step, type StepResult } from '../runner/index.js';
import { FileStore } from '../store/index.js';
import { readFlag } from './args.js';

const TARGET_TEXT = '我的';
/**
 * 必须限定在底部：页面标题也叫「我的」，只按文案匹配会点到左上角标题（实测踩过）。
 * 底部 tab 栏在任何页面都存在，所以这个选择器与起始页面无关。
 */
const TARGET_REGION = 'bottom' as const;
/**
 * 冷启动时系统会弹「暂无可用打开方式」，弹窗是模态的，dumpLayout 只返回弹窗节点，
 * 业务文案全部消失（实测踩过）。所以取树后先尝试点掉它，再重新取树。
 */
const SYSTEM_DIALOG_BUTTON = '知道了';
const SETTLE_MS = 3000;
const TOTAL_STEPS = 4;

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function main(): Promise<void> {
  const config = loadConfigFromEnv();
  const device = createDevice('hdc', {
    hdcPath: config.hdc.path,
    timeoutMs: config.hdc.timeoutMs,
  });
  const store = new FileStore(config.run.runsDir);

  // 设备选择三层优先级：--device > .env DEVICE_SERIAL > 自动发现（USB 优先，docs/05 §3.4）
  const entries = await discoverDevices({
    hdcPath: config.hdc.path,
    timeoutMs: config.hdc.timeoutMs,
  });
  const choice = selectDevice({
    cli: readFlag(process.argv.slice(2), 'device'),
    env: config.device.serial,
    entries,
  });
  const serial = choice.serial;

  await device.connect({ serial });
  const origin = choice.transport === undefined ? choice.source : choice.source + ' / ' + choice.transport;
  logger.info('[1/' + TOTAL_STEPS + '] 连接设备 ' + serial + '（' + origin + '）✔');

  await device.launch(config.app.bundleName, config.app.ability, config.app.uri);
  await sleep(SETTLE_MS);
  logger.info('[2/' + TOTAL_STEPS + '] 启动 ' + config.app.bundleName + ' ✔');

  let layout = await device.layout();
  if (layout === null) throw new Error('拿不到布局树，无法确定点击目标');

  const dialogButton = findElementCenter(layout, { text: SYSTEM_DIALOG_BUTTON, type: 'Button' });
  if (dialogButton !== null) {
    await device.tap(dialogButton);
    await sleep(SETTLE_MS);
    logger.warn(
      '已关闭系统弹窗「' +
        SYSTEM_DIALOG_BUTTON +
        '」(' +
        dialogButton.x +
        ',' +
        dialogButton.y +
        ')，重新取布局树',
    );
    const refreshed = await device.layout();
    if (refreshed === null) throw new Error('关闭系统弹窗后拿不到布局树');
    layout = refreshed;
  }

  const point = findElementCenter(layout, { text: TARGET_TEXT, region: TARGET_REGION });
  if (point === null) {
    throw new Error('布局树里找不到文案「' + TARGET_TEXT + '」，无法确定点击目标');
  }

  const run = await store.createRun({ device: serial, bundleName: config.app.bundleName });
  const steps: Step[] = [
    { index: 1, intent: '截图' },
    {
      index: 2,
      intent: '点击「' + TARGET_TEXT + '」(' + point.x + ',' + point.y + ')',
      action: { type: 'tap', point },
    },
  ];

  const result = await runSteps(
    steps,
    { run, device, store },
    {
      onStep: (stepResult: StepResult) => {
        const stepNo = stepResult.index + 2;
        const mark = stepResult.ok ? '✔' : '✘';
        const path = stepResult.artifacts?.screenshotPath ?? '';
        logger.info('[' + stepNo + '/' + TOTAL_STEPS + '] ' + stepResult.intent + ' → ' + path + ' ' + mark);
        if (!stepResult.ok) logger.error('步骤失败：' + (stepResult.error ?? '未知错误'));
      },
    },
  );

  logger.info(
    '运行目录：' + config.run.runsDir + '/' + result.runId + '（status=' + result.status + '）',
  );
  if (result.status !== 'completed') process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exitCode = 1;
});
