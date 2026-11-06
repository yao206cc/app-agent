/**
 * 阶段 3 演示入口：PRD → 定点（docs/08 §三）。
 *
 * 用法：
 *   npm run demo:prd -- --url https://joyspace.jd.com/pages/xxxx
 *   npm run demo:prd -- --file ./data/prd.md --max-chars 30000
 *
 * 退出码：0 = 产出 ≥3 条合法定点；1 = 取正文失败 / 模型输出不合法 / 定点不足 3 条。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfigFromEnv } from '../config/index.js';
import { logger } from '../logger/index.js';
import { createInference } from '../inference/index.js';
import { parsePrd } from '../target/index.js';
import type { VerificationPoint } from '../contracts/index.js';
import { fetchJoyspaceDoc } from './prd-intake.js';
import { readFlag } from './args.js';

/** 阶段 3 退出条件：≥3 条可跑定点（docs/08 §三）。 */
const MIN_POINTS = 3;

interface Source {
  markdown: string;
  ref: string;
}

async function readSource(url: string | undefined, file: string | undefined, cmd: string): Promise<Source> {
  if (url !== undefined) {
    logger.info('读取 JoySpace：' + url);
    const doc = await fetchJoyspaceDoc(url, { cmd });
    logger.info('标题：' + doc.title + '（正文 ' + doc.body.length + ' 字符）');
    return { markdown: doc.body, ref: url };
  }
  if (file !== undefined) {
    const markdown = await readFile(file, 'utf8');
    logger.info('读取本地文件：' + file + '（' + markdown.length + ' 字符）');
    return { markdown, ref: file };
  }
  throw new Error('用法：npm run demo:prd -- --url <joyspace-url> 或 --file <本地 md>');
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
  const source = await readSource(readFlag(argv, 'url'), readFlag(argv, 'file'), config.joyspace.cmd);

  const client = createInference(config.reasoning);
  const points = await parsePrd(source.markdown, {
    client,
    ref: source.ref,
    maxChars: readMaxChars(argv),
  });

  logger.info('定点：' + points.length + ' 条（来源 ' + source.ref + '）');
  points.forEach((point, index) => logger.info(describePoint(index, point)));

  const dir = join(config.run.runsDir, 'prd-' + Date.now());
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'prd.md'), source.markdown, 'utf8');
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
