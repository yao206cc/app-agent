/**
 * 阶段 2 演示入口：观测 → 元素提取 → 按文案定位 → 指纹稳定性（docs/08 §三 阶段 2）。
 *
 * 用法：
 *   npm run demo:perception -- --text 我的
 *   npm run demo:perception -- --text 购物车 --device 2HZ0224A23008043
 *
 * 退出码：0 = 文案找到且两次指纹一致；1 = 任一不满足（不吞错）。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfigFromEnv } from '../config/index.js';
import { logger } from '../logger/index.js';
import { discoverDevices, selectDevice } from '../device/discovery.js';
import { createDevice } from '../device/registry.js';
import {
  createPerceiver,
  extractElements,
  findByText,
  findElementCenter,
  type UiElement,
} from '../perception/index.js';
import { readFlag } from './args.js';

/** 列表最多打这么多条：真机页面动辄上百个节点，全打会把终端刷爆。 */
const MAX_LISTED = 12;

function describeElement(element: UiElement): string {
  const label = element.text ?? element.label ?? '(无文案)';
  const kind = element.type ?? '?';
  return label + ' [' + kind + '] (' + element.center.x + ',' + element.center.y + ') ' + element.region;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const wanted = readFlag(argv, 'text');
  const config = loadConfigFromEnv();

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

  const dir = join(config.run.runsDir, 'perception-' + Date.now());
  let shots = 0;
  const perceiver = createPerceiver({
    saveScreenshot: async (png) => {
      shots += 1;
      await mkdir(dir, { recursive: true });
      const path = join(dir, 'shot-' + shots + '.png');
      await writeFile(path, png);
      return path;
    },
  });

  const first = await perceiver.observe(device);
  logger.info(
    '观测 1：截图 ' +
      first.screenshot.width +
      'x' +
      first.screenshot.height +
      ' → ' +
      first.screenshot.path,
  );
  logger.info('观测 1：指纹 ' + first.signature);

  if (first.layout === null) {
    throw new Error('拿不到布局树：元素提取与文案定位都做不了（不伪造空树）');
  }

  const elements = extractElements(first.layout);
  const clickable = extractElements(first.layout, { clickableOnly: true });
  logger.info('元素：共 ' + elements.length + ' 个，其中自身可点击 ' + clickable.length + ' 个');
  for (const element of clickable.slice(0, MAX_LISTED)) {
    logger.info('  可点击 · ' + describeElement(element));
  }

  let located = true;
  if (wanted !== undefined) {
    const matches = findByText(first.layout, wanted);
    const point = findElementCenter(first.layout, { text: wanted });
    if (point === null) {
      located = false;
      logger.error('按文案「' + wanted + '」找不到元素');
    } else {
      logger.info(
        '按文案「' + wanted + '」命中 ' + matches.length + ' 个，取第一个中心 (' + point.x + ',' + point.y + ')',
      );
    }
  } else {
    logger.warn('没给 --text，跳过文案定位（验收要求 ② 需要它）');
  }

  const second = await perceiver.observe(device);
  logger.info('观测 2：指纹 ' + second.signature);
  const stable = first.signature === second.signature;
  if (stable) logger.info('指纹稳定：两次观测一致 ✔');
  else logger.error('指纹不稳定：两次观测不一致（同页面应一致）');

  await writeFile(
    join(dir, 'page-state.json'),
    JSON.stringify({ first, elements, clickable }, null, 2),
    'utf8',
  );
  logger.info('证据目录：' + dir);

  if (!located || !stable) process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exitCode = 1;
});

