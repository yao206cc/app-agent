/**
 * 数据态知识库维护入口（docs/05 §3.5）。
 *
 * 用法：
 *   npm run demo:state -- --list
 *   npm run demo:state -- --set settlement-no-gift --page 结算页 --desc "无赠金楼层" --uri "yhd://settlement?mock=1&gift=none"
 *   npm run demo:state -- --set order-detail-done --page 订单详情页 --desc "已完成订单" --web "https://beta-yhd.m.jd.com/otsh5/pages/order/detail/index?orderId=3663238013877002" --expect "支付方式"
 *   npm run demo:state -- --set gift-expired --page 结算页 --desc "赠金已过期" --manual "把赠金余额改成 0 后重进结算页"
 *   npm run demo:state -- --rm settlement-no-gift
 *
 * 为什么要有这个入口：知识库是长期积累的，手改 JSON 容易漏字段、写错 kind；
 * 这里统一校验后落盘，报错直接指出缺哪个参数。
 *
 * 退出码：0 = 成功；1 = 参数不合法 / 读盘失败。
 */
import { loadConfigFromEnv } from '../config/index.js';
import { logger } from '../logger/index.js';
import { StateStore, type DataStateEntry } from '../store/index.js';
import { hasFlag, readFlag } from './args.js';

function describe(entry: DataStateEntry): string {
  const how =
    entry.how.kind === 'uri'
      ? 'uri ' + entry.how.uri
      : entry.how.kind === 'web'
        ? 'web ' + entry.how.url
        : 'manual（人工构造）';
  const verified = entry.verifiedAt === undefined ? '未真机确认' : 'verifiedAt ' + entry.verifiedAt;
  const expect = entry.expectText === undefined ? '' : ' · 到页校验「' + entry.expectText + '」';
  return '  ' + entry.id + ' · ' + entry.page + ' · ' + entry.description + ' → ' + how + expect + '（' + verified + '）';
}

/** 构造方式三选一：给多个或一个都不给都无法确定怎么摆状态，直接报错不猜。 */
function readHow(argv: string[]): DataStateEntry['how'] {
  const uri = readFlag(argv, 'uri');
  const web = readFlag(argv, 'web');
  const manual = readFlag(argv, 'manual');
  const given = [uri, web, manual].filter((value) => value !== undefined).length;
  if (given > 1) {
    throw new Error('--uri / --web / --manual 只能给一个：一个状态只有一种构造方式');
  }
  if (uri !== undefined) return { kind: 'uri', uri };
  if (web !== undefined) return { kind: 'web', url: web };
  if (manual !== undefined) return { kind: 'manual', steps: manual };
  throw new Error(
    '--set 需要 --uri <端上深链> / --web <H5 地址> / --manual <人工步骤> 之一：没写构造方式，demo:run 无法把 App 摆到该状态',
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfigFromEnv();
  const store = new StateStore(config.run.statesDir, config.app.bundleName);

  if (hasFlag(argv, 'list')) {
    const states = await store.load();
    logger.info('知识库：' + store.filePath + '（' + states.length + ' 条）');
    for (const entry of states) logger.info(describe(entry));
    return;
  }

  const removeId = readFlag(argv, 'rm');
  if (removeId !== undefined) {
    const removed = await store.remove(removeId);
    if (!removed) throw new Error('知识库里没有数据态「' + removeId + '」：' + store.filePath);
    logger.info('已删除数据态「' + removeId + '」');
    return;
  }

  const id = readFlag(argv, 'set');
  if (id === undefined) {
    throw new Error(
      '用法：--list | --set <id> --page <页面> (--uri <深链> | --web <H5 地址> | --manual <步骤>) [--expect <到页文案>] | --rm <id>',
    );
  }
  const page = readFlag(argv, 'page');
  if (page === undefined) throw new Error('--set 需要 --page <页面名>：知识库条目要能被人一眼认出来');
  const entry: DataStateEntry = {
    id,
    page,
    description: readFlag(argv, 'desc') ?? page,
    how: readHow(argv),
    source: 'manual',
  };
  const expectText = readFlag(argv, 'expect');
  if (expectText !== undefined) {
    if (entry.how.kind === 'manual') {
      throw new Error('--expect 只对 --uri / --web 有意义：manual 类不自动构造，没有「到页」可校验');
    }
    entry.expectText = expectText;
  }
  await store.upsert(entry);
  logger.info('已登记数据态「' + id + '」→ ' + store.filePath);
  logger.info(
    '  下次 demo:run 遇到 dataState=' + id + ' 的定点会按知识库构造（manual 类判 blocked 并打印步骤）' +
      (entry.expectText === undefined ? '' : '；构造后校验布局树里有「' + entry.expectText + '」，没有判 blocked'),
  );
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exitCode = 1;
});

