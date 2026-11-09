/**
 * 判定（docs/08 §三 阶段 4）。
 *
 * 只读证据：不认识设备、不碰 store 的写入（docs/04 §4.2 承重墙 2）。
 * 阶段 4 只做确定性断言；`log-*` 与 `visual` 没有证据来源，一律判 uncertain，不猜。
 */
import type { Assertion, LayoutNode, Verdict, VerdictStatus, VerificationPoint } from '../contracts/index.js';
import { flatten, matchSelector } from '../selector/index.js';

/** 一次观测（judge 的输入）：只取定点那一步的 observe 证据。 */
export interface Observation {
  stepIndex: number;
  screenshotPath: string;
  layoutPath: string | null;
  layout: LayoutNode | null;
}

export interface JudgeInput {
  runId: string;
  point: VerificationPoint;
  observation: Observation;
  /** 页面错误特征（.env 的 PAGE_ERROR_PATTERNS）；命中即整条定点 blocked */
  errorPatterns: string[];
}

export interface Judge {
  judge(input: JudgeInput): Verdict[];
}

/** 断言没有 id，用「定点 id + 下标」拼一个，报告里能直接指回第几条断言。 */
export function assertionIdOf(pointId: string, index: number): string {
  return pointId + '#' + index;
}

function evidenceOf(observation: Observation): string[] {
  return observation.layoutPath === null
    ? [observation.screenshotPath]
    : [observation.screenshotPath, observation.layoutPath];
}

function pageTexts(layout: LayoutNode): string[] {
  const texts: string[] = [];
  for (const node of flatten(layout)) {
    if (node.text !== undefined && node.text.trim() !== '') texts.push(node.text);
  }
  return texts;
}

/**
 * 页面到底渲染出来没有。
 *
 * 为什么必须单独判：网络断了的时候断言一定找不到元素，直接判 fail 会把
 * 「环境问题」说成「功能坏了」（2026-11-09 实测踩过，见 docs/09 §四）。
 */
function brokenPageReason(observation: Observation, errorPatterns: string[]): string | null {
  if (observation.layout === null) return '拿不到布局树：没有任何可判的证据（不伪造结论）';
  const texts = pageTexts(observation.layout);
  const hit = errorPatterns.find((pattern) => texts.some((text) => text.includes(pattern)));
  if (hit !== undefined) return '页面疑似未渲染：命中错误页特征「' + hit + '」';
  return null;
}

interface AssertionResult {
  status: VerdictStatus;
  reason: string;
}

function judgeAssertion(assertion: Assertion, layout: LayoutNode): AssertionResult {
  switch (assertion.kind) {
    case 'element-exists': {
      const hits = matchSelector(layout, assertion.selector);
      const label = assertion.selector.text ?? assertion.selector.type ?? '?';
      return hits.length > 0
        ? { status: 'pass', reason: '找到 ' + hits.length + ' 个匹配「' + label + '」的元素' }
        : { status: 'fail', reason: '页面上没有匹配「' + label + '」的元素' };
    }
    case 'text-equals':
    case 'text-contains': {
      const label = assertion.selector.text ?? assertion.selector.type ?? '?';
      const node = matchSelector(layout, assertion.selector)[assertion.selector.index ?? 0];
      if (node === undefined) return { status: 'fail', reason: '页面上没有匹配「' + label + '」的元素' };
      const actual = node.text ?? '';
      const ok = assertion.kind === 'text-equals' ? actual === assertion.expected : actual.includes(assertion.expected);
      const how = assertion.kind === 'text-equals' ? '等于' : '包含';
      return ok
        ? { status: 'pass', reason: '「' + actual + '」' + how + '「' + assertion.expected + '」' }
        : { status: 'fail', reason: '实际「' + actual + '」不' + how + '「' + assertion.expected + '」' };
    }
    case 'log-contains':
    case 'no-error-log':
      return { status: 'uncertain', reason: '日志通道未接入：阶段 4 只判确定性断言，不猜日志' };
    case 'visual':
      return { status: 'uncertain', reason: '视觉断言需要 perception + 视觉模型，阶段 4 未接' };
  }
}

/** 一条定点的全部断言结论。页面不可用时整条 blocked，不再逐条判。 */
export function judgePoint(input: JudgeInput): Verdict[] {
  const evidence = evidenceOf(input.observation);
  const broken = brokenPageReason(input.observation, input.errorPatterns);

  return input.point.assertions.map((assertion, index) => {
    const base = {
      pointId: input.point.id,
      assertionId: assertionIdOf(input.point.id, index),
      runId: input.runId,
      evidence,
    };
    if (broken !== null) return { ...base, status: 'blocked', confidence: 0, reason: broken };
    if (input.observation.layout === null) {
      return { ...base, status: 'blocked', confidence: 0, reason: '拿不到布局树' };
    }
    const result = judgeAssertion(assertion, input.observation.layout);
    const confidence = result.status === 'pass' || result.status === 'fail' ? 1 : 0;
    return { ...base, status: result.status, confidence, reason: result.reason };
  });
}

export function createJudge(): Judge {
  return { judge: judgePoint };
}
