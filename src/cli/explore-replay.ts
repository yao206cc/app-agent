/**
 * 重放输入：读 data/runs/<runId>/decision-*.json（docs/05 §3.7）。
 *
 * 为什么单独一个文件：这些文件是**外部数据**（可能被手改、可能来自旧版本），
 * 字段不全就报错并指出是哪个文件哪个字段；动作结构复用 target 的 parseAction，
 * 不再写第二份 PlannedAction 校验器。
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExploreCandidate, ExploreDecision } from '../contracts/index.js';
import { parseAction } from '../target/index.js';

/** 只认 store.saveDecision 写出的命名：decision-001.json（三位补零）。 */
const DECISION_FILE = /^decision-\d{3}\.json$/;

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(path + '：必须是 JSON 对象');
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(path + '：必须是非空字符串');
  return value;
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || Number.isNaN(value)) throw new Error(path + '：必须是数字');
  return value;
}

function parseCandidate(value: unknown, path: string): ExploreCandidate {
  const raw = asRecord(value, path);
  const candidate: ExploreCandidate = {
    action: parseAction(raw.action, path + '.action'),
    score: asNumber(raw.score, path + '.score'),
  };
  if (raw.reason !== undefined) candidate.reason = asString(raw.reason, path + '.reason');
  return candidate;
}

function parseDecisionFile(value: unknown, path: string): ExploreDecision {
  const raw = asRecord(value, path);
  const stepIndex = asNumber(raw.stepIndex, path + '.stepIndex');
  if (!Number.isInteger(stepIndex) || stepIndex < 1) {
    throw new Error(path + '.stepIndex：必须是从 1 开始的整数（与 step-001 证据目录同号）');
  }
  const rawCandidates = raw.candidates;
  if (!Array.isArray(rawCandidates)) throw new Error(path + '.candidates：必须是数组');
  const decision: ExploreDecision = {
    stepIndex,
    pageSignature: asString(raw.pageSignature, path + '.pageSignature'),
    candidates: rawCandidates.map((item, index) =>
      parseCandidate(item, path + '.candidates[' + index + ']'),
    ),
    chosen: parseAction(raw.chosen, path + '.chosen'),
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    model: asString(raw.model, path + '.model'),
    promptHash: asString(raw.promptHash, path + '.promptHash'),
  };
  if (raw.tokens !== undefined) decision.tokens = asNumber(raw.tokens, path + '.tokens');
  return decision;
}

/**
 * 读一个 run 目录里的全部决策，按步号升序。
 *
 * 目录不存在 / 一条决策都没有都算错：--replay 给错 runId 时要立刻说清楚，
 * 不能静默跑一轮「什么都没做」的探索。
 */
export async function readDecisions(dir: string): Promise<ExploreDecision[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => DECISION_FILE.test(name)).sort();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error('读不到重放目录 ' + dir + '：' + reason + '（--replay 要给 data/runs 下的 runId）');
  }
  if (names.length === 0) {
    throw new Error(
      '重放目录里没有 decision-*.json：' + dir + '（这一轮不是探索，或一次模型都没调）',
    );
  }
  const decisions: ExploreDecision[] = [];
  for (const name of names) {
    const text = await readFile(join(dir, name), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(name + ' 不是合法 JSON：' + reason);
    }
    decisions.push(parseDecisionFile(parsed, name));
  }
  return decisions;
}

