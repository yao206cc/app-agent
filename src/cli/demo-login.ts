/**
 * 阶段 5 补强入口：登录（人工代理）→ 记住会话（docs/05 §3.9）。
 *
 * 用法：
 *   npm run demo:login -- --env uat
 *   npm run demo:login                 # 用上次登录环境（data/session/<bundle>.json）
 *   npm run demo:login -- --env test --device 10.252.99.148:5555
 *
 * 为什么凭据只来自 .env：账号是「换人 / 换环境就变」的配置（AGENTS §3.1），
 * 写进代码或命令行参数都会进 shell 历史。密码只进内存，日志与会话文件都不写。
 *
 * 退出码：0 = 已登录或登录成功；1 = blocked（需人工）/ failed（凭据或页面不对）。
 */
import { loadConfigFromEnv } from '../config/index.js';
import { discoverDevices, selectDevice } from '../device/discovery.js';
import { createDevice } from '../device/registry.js';
import { logger } from '../logger/index.js';
import { openApp } from './app-session.js';
import { readFlag } from './args.js';
import { readEnvironmentRequest, switchEnvironment } from './environment.js';
import { login, type LoginAccount } from './login.js';
import { readSession, writeSession } from './session.js';

/** netEnv → 账号配置键：与 docs/05 §3.9 的对应关系写死在一处，避免两处漂移。 */
const ACCOUNT_KEYS = {
  production: 'TEST_ACCOUNT_PRODUCTION',
  uat: 'TEST_ACCOUNT_UAT',
  test: 'TEST_ACCOUNT_TEST',
} as const;

type NetEnv = keyof typeof ACCOUNT_KEYS;

/** 会话文件里的 netEnv 是外部数据：不合法就报错，不许拿它去索引配置（会静默拿到 undefined）。 */
function toNetEnv(value: string | undefined): NetEnv | undefined {
  if (value === 'production' || value === 'uat' || value === 'test') return value;
  return undefined;
}

/** 解析 `pin:password`：按第一个冒号切，密码里允许有冒号。 */
function parseAccount(raw: string, key: string): LoginAccount {
  const index = raw.indexOf(':');
  if (index <= 0 || index === raw.length - 1) {
    throw new Error(key + ' 格式必须是 pin:password（参考 .env.example，docs/05 §3.9）');
  }
  return { pin: raw.slice(0, index), password: raw.slice(index + 1) };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfigFromEnv();
  // 环境参数在连设备之前校验完：非法直接退出，不浪费一轮真机（docs/05 §3.8）
  const envRequest = readEnvironmentRequest(argv, config.environment);

  const session = await readSession(config.session.dir, config.app.bundleName);
  const requestedEnv = envRequest?.netEnv ?? session?.netEnv;
  const netEnv = toNetEnv(requestedEnv);
  if (netEnv === undefined && requestedEnv !== undefined) {
    throw new Error(
      '会话文件里的 netEnv 不合法：' +
        requestedEnv +
        '（只支持 production / uat / test，删掉会话文件后重跑 demo:login -- --env <环境>，docs/05 §3.9）',
    );
  }
  if (netEnv === undefined) {
    throw new Error(
      '不带 --env 时读不到上次登录环境（' +
        config.session.dir +
        '/' +
        config.app.bundleName +
        '.json 不存在）：请显式给 --env production|uat|test（docs/05 §3.9）',
    );
  }
  const accountKey = ACCOUNT_KEYS[netEnv];
  const rawAccount = config.login.accounts[netEnv];
  if (rawAccount === undefined) {
    throw new Error('缺少 ' + accountKey + '：请在 .env 里填该环境的测试账号，格式 pin:password（docs/05 §3.9）');
  }
  const account = parseAccount(rawAccount, accountKey);

  if (config.login.entryTexts.length === 0) {
    throw new Error('缺少 LOGIN_ENTRY_TEXTS：请在 .env 里按点击顺序填登录入口文案（参考 .env.example，docs/05 §3.9）');
  }
  if (config.login.submitText === undefined) {
    throw new Error('缺少 LOGIN_SUBMIT_TEXT：请在 .env 里填登录提交按钮文案（参考 .env.example，docs/05 §3.9）');
  }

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

  // 换环境：先投递参数，再由下面的冷启动完成重启（docs/05 §3.8）
  const environment =
    envRequest === undefined
      ? undefined
      : await switchEnvironment(device, config.app, config.environment, envRequest);
  if (environment !== undefined) logger.info('环境：' + environment.netEnv);

  await openApp(device, config.app);
  logger.info('已启动 ' + config.app.bundleName + '（冷启动）');

  const outcome = await login(device, {
    account,
    entryTexts: config.login.entryTexts,
    submitText: config.login.submitText,
    loginMarkers: config.preflight.loginMarkers,
    challengeTexts: config.login.challengeTexts,
  });

  if (outcome.status === 'already-logged-in') {
    logger.info('登录态：已登录（LOGIN_MARKERS 未命中），不重复登录');
    return;
  }
  if (outcome.status === 'logged-in') {
    const path = await writeSession(config.session.dir, config.app.bundleName, {
      pin: account.pin,
      netEnv,
      loggedInAt: new Date().toISOString(),
      verifiedBy: 'preflight',
    });
    logger.info('登录成功：会话已写入 ' + path + '（只记 pin，不记密码）');
    return;
  }

  logger.error('登录' + (outcome.status === 'blocked' ? '阻塞' : '失败') + '：' + outcome.reason);
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exitCode = 1;
});
