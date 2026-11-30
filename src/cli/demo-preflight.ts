/**
 * 前置检查独立入口（docs/05 §3.6）。
 *
 * 为什么单独一个 demo：前置检查是被三种场景复用的能力（point / explore / goal），
 * 它自己也要能单独跑——换设备 / 换环境 / 换账号时先确认「这台机器现在能不能跑」，
 * 不用等一整轮探索跑完才发现登录态失效。
 */
import { join } from 'node:path';
import { loadConfigFromEnv } from '../config/index.js';
import { discoverDevices, selectDevice } from '../device/discovery.js';
import { createDevice } from '../device/registry.js';
import { logger, setLogLevel } from '../logger/index.js';
import { FileStore } from '../store/index.js';
import { openApp } from './app-session.js';
import { hasFlag, readFlag } from './args.js';
import { PREFLIGHT_PROFILES, runPreflight, type PreflightProfile } from './preflight/index.js';
import { readSession } from './session.js';

function readProfile(argv: string[]): PreflightProfile {
  const raw = readFlag(argv, 'profile');
  if (raw === undefined && !hasFlag(argv, 'profile')) return 'point';
  const names = Object.keys(PREFLIGHT_PROFILES);
  const profile = names.find((name): name is PreflightProfile => name === raw);
  if (profile === undefined) {
    throw new Error('--profile 需要 ' + names.join(' / ') + '，当前是「' + (raw ?? '未填写') + '」');
  }
  return profile;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const profile = readProfile(argv);
  const requestedEnv = readFlag(argv, 'expect-env');
  if (requestedEnv === undefined && hasFlag(argv, 'expect-env')) {
    throw new Error('--expect-env 需要填写期望环境；此参数只检查，不切换环境');
  }
  const config = loadConfigFromEnv();
  setLogLevel(config.log.level);
  // 期望环境：--expect-env > 会话文件；都没有 = 未知（environment 项 skip）
  const session = await readSession(config.session.dir, config.app.bundleName);
  const expectedEnv = requestedEnv ?? session?.netEnv;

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

  // 默认冷启动：与 demo:run 一致，起始状态可复现；--warm 检查「当前页面」
  if (!hasFlag(argv, 'warm')) {
    await openApp(device, config.app);
    logger.info('已启动 ' + config.app.bundleName + '（冷启动）');
  }

  const record = await runPreflight(
    device,
    {
      bundleName: config.app.bundleName,
      errorPatterns: config.judge.errorPatterns,
      loginMarkers: config.preflight.loginMarkers,
      expectedEnv,
      envHostMarkers: config.preflight.envHostMarkers,
      envStrict: config.preflight.envStrict,
    },
    profile,
  );

  const store = new FileStore(config.run.runsDir);
  const run = await store.createRun({ device: choice.serial, bundleName: config.app.bundleName });
  await store.setPreflight(run, record);
  await store.finish(run, record.ok ? 'completed' : 'failed');
  logger.info('检查记录：' + join(config.run.runsDir, run.runId, 'run.json'));

  logger.info('场景：' + profile + '（期望环境：' + (expectedEnv ?? '未知') + '）');
  for (const check of record.checks) {
    const line = '[' + check.status + '] ' + check.id + (check.detail === undefined ? '' : '：' + check.detail);
    if (check.status === 'block') logger.error(line);
    else if (check.status === 'warn') logger.warn(line);
    else logger.info(line);
  }
  for (const tip of record.advice) logger.info('  建议：' + tip);
  if (record.observed !== undefined) {
    const host = record.observed.host === null ? '' : '（' + record.observed.host + '）';
    logger.info('环境观测：' + (record.observed.env ?? '未识别') + host);
  }
  if (hasFlag(argv, 'json')) logger.info(JSON.stringify(record, null, 2));
  logger.info(record.ok ? '前置检查：通过' : '前置检查：未通过（' + record.reasons.length + ' 项阻断）');
  if (!record.ok) process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exitCode = 1;
});
