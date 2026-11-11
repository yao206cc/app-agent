/**
 * 目标决策的确定性校验（docs/05 §3.12）。
 *
 * 与好奇心决策的区别：允许「goalReached=true + 0 候选」。
 * 但 goalReached 只是候选，不是结论——judge 用 successCriteria 复核后才算数（docs/07 准则 1）。
 */
import type { ExploreCandidate } from '../contracts/index.js';
import { extractJsonValue } from '../inference/index.js';
import {
  guardBlockedKeys,
  hasScrollWords,
  isScrollIntentCandidate,
  NoCandidateError,
  parseCandidates,
  type ParseOptions,
} from './parse.js';

const RAW_PREVIEW = 200;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export interface ParsedGoalDecision {
  candidates: ExploreCandidate[];
  reason: string;
  assessment: string;
  goalReached: boolean;
}

export function parseGoalDecision(raw: string, options: ParseOptions): ParsedGoalDecision {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonValue(raw));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      '模型输出不是合法 JSON：' + reason + '（原文前 ' + RAW_PREVIEW + ' 字符：' + raw.slice(0, RAW_PREVIEW) + '）',
    );
  }
  const record = asRecord(parsed);
  if (record === null) {
    throw new Error('模型输出不是 JSON 对象：' + raw.slice(0, RAW_PREVIEW));
  }

  const goalReached = record.goalReached === true;
  // 声称已达成时允许没有候选；否则必须有能执行的下一步
  const dropped: string[] = [];
  const candidates = parseCandidates(record.candidates ?? [], options, raw, dropped);
  if (candidates.length === 0 && !goalReached) {
    // 区分「页面上没有入口」与「入口被护栏挡住」：后者是到不了（blocked），不是没找到
    const rawCandidates = Array.isArray(record.candidates) ? record.candidates : [];
    const blockedKeys = guardBlockedKeys(rawCandidates, options);
    const guardBlocked = blockedKeys.length > 0;
    // 模型想滚动但只写了 elementIndex:-1 / key=scroll：重问一次，别直接按返回把页面退掉
    const assessment = typeof record.assessment === 'string' ? record.assessment : '';
    const scrollIntent =
      rawCandidates.some((item) => isScrollIntentCandidate(item, options)) ||
      hasScrollWords(assessment);
    throw new NoCandidateError(
      '模型没给出任何合法候选' +
        (dropped.length === 0 ? '' : '；被丢弃：' + dropped.slice(0, 3).join('、')) +
        '（白名单：elementIndex / key / scroll；越界、命中禁止文案 / 出界文案、非可点击元素都会被丢弃）',
      guardBlocked,
      scrollIntent,
      blockedKeys,
    );
  }

  return {
    candidates,
    reason: typeof record.reason === 'string' ? record.reason : '',
    assessment: typeof record.assessment === 'string' ? record.assessment : '',
    goalReached,
  };
}

