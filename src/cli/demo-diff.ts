/**
 * 阶段 5 演示入口：git diff → 定点（docs/08 §三，契约见 docs/05 §3.3.3）。
 *
 * 用法：
 *   npm run demo:diff -- --repo ../yhd-new                      # 工作区（含暂存区）
 *   npm run demo:diff -- --repo ../yhd-new --range HEAD~1..HEAD # 某个提交范围
 *   npm run demo:diff -- --repo ../yhd-new --staged             # 只看暂存区
 *   npm run demo:diff -- --file ./data/change.patch             # 已有 patch 文件
 *
 * 退出码：0 = 产出 ≥3 条合法定点；1 = 取 diff 失败 / 无用户可见变化 / 模型输出不合法 / 定点不足 3 条。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { loadConfigFromEnv } from '../config/index.js';
import { logger } from '../logger/index.js';
import { createInference } from '../inference/index.js';
import { parseDiff } from '../target/index.js';
import type { VerificationPoint } from '../contracts/index.js';
import { readDiff, type DiffSource } from './diff-intake.js';
import { hasFlag, readFlag } from './args.js';

/** 阶段 5 退出条件：≥3 条可跑定点（docs/08 §三）。 */
const MIN_POINTS = 3;

async function readSource(argv: string[]): Promise<DiffSource> {
  const file = readFlag(argv, 'file');
  if (file !== undefined) {
    const text = await readFile(file, 'utf8');
    logger.info('读取 patch 文件：' + file + '（' + text.length + ' 字符）');
    return { text, ref: file };
  }
  const repo = resolve(readFlag(argv, 'repo') ?? process.cwd());
  const range = readFlag(argv, 'range');
  const staged = hasFlag(argv, 'staged');
  logger.info('读取 git diff：' + repo + (range === undefined ? (staged ? '（暂存区）' : '（工作区）') : '（' + range + '）'));
  return readDiff({ repo, range, staged });
}

function readMaxChars(argv: string[]): number | undefined {
  const raw = readFlag(argv, 'max-chars');
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('--max-chars 必须是正整数，实际是 ' + raw);
  }
  return value;
}

function describePoint(index: number, point: VerificationPoint): string {
  return (
    '  ' +
    (index + 1) +
    '. [' +
    point.priority +
    '] ' +
    point.id +
    ' · ' +
    point.title +
    '（动作 ' +
    point.action.length +
    ' 个 / 断言 ' +
    point.assertions.length +
    ' 条）'
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfigFromEnv();
  const source = await readSource(argv);
  logger.info('diff：' + source.text.length + ' 字符（来源 ' + source.ref + '）');

  const client = createInference(config.reasoning);
  const points = await parseDiff(source.text, {
    client,
    ref: source.ref,
    maxChars: readMaxChars(argv),
  });

  logger.info('定点：' + points.length + ' 条（来源 ' + source.ref + '）');
  points.forEach((point, index) => logger.info(describePoint(index, point)));

  const dir = join(config.run.runsDir, 'diff-' + Date.now());
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'diff.patch'), source.text, 'utf8');
  await writeFile(join(dir, 'points.json'), JSON.stringify(points, null, 2), 'utf8');
  logger.info('证据目录：' + dir);

  if (points.length < MIN_POINTS) {
    logger.error('定点只有 ' + points.length + ' 条，少于验收要求的 ' + MIN_POINTS + ' 条');
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(message);
  process.exitCode = 1;
});
