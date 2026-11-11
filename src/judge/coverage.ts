/**
 * 目标覆盖结论（docs/05 §3.12）。
 *
 * 模型说「已达成」不算数：这里把 GoalSpec 翻成定点，交给 judgePoint 用
 * successCriteria 逐条复核，再映射成四态 CoverageVerdict（docs/07 准则 1）。
 *
 * 铁律：not-found ≠ not-implemented（docs/09 R22）。reason 只描述
 * 「在搜索范围内没找到符合 PRD 的表现」，不许写「功能没做」。
 */
import type {
  CoverageScope,
  CoverageStatus,
  CoverageVerdict,
  GoalSpec,
  VerificationPoint,
  Verdict,
} from '../contracts/index.js';
import { judgePoint, type Observation, type VisionJudge } from './index.js';

export interface GoalJudgeInput {
  runId: string;
  goal: GoalSpec;
  observation: Observation;
  errorPatterns: string[];
  /** 搜索范围：not-found / uncertain 必须带（docs/05 §3.12） */
  scope?: CoverageScope;
  /** PRD 来源时指回 Requirement.id */
  requirementId?: string;
}

/** GoalSpec → VerificationPoint：判据与定点断言是同一个结构，直接复用 judgePoint。 */
export function verificationPointOf(goal: GoalSpec): VerificationPoint {
  return {
    id: goal.id,
    title: goal.objective,
    source: { kind: 'manual', ref: goal.source.ref },
    precondition: [],
    action: [],
    assertions: goal.successCriteria,
    priority: 'P0',
  };
}

/** 全部判据通过：循环里用它做「便宜的先判」，通过就不再调模型。 */
export function goalSatisfied(verdicts: Verdict[]): boolean {
  return verdicts.length > 0 && verdicts.every((verdict) => verdict.status === 'pass');
}

function uniqueEvidence(verdicts: Verdict[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const verdict of verdicts) {
    for (const path of verdict.evidence) {
      if (seen.has(path)) continue;
      seen.add(path);
      paths.push(path);
    }
  }
  return paths;
}

/**
 * 断言结论 → 覆盖结论。
 *
 * 优先级：blocked（页面不可用）> fail（没找到符合的表现）> uncertain（判不了）> verified。
 * 混着 pass + uncertain 时判 uncertain：部分判不了就不能说「已验证」。
 */
export function coverageOf(input: {
  goal: GoalSpec;
  verdicts: Verdict[];
  scope?: CoverageScope;
  requirementId?: string;
}): CoverageVerdict {
  const { goal, verdicts } = input;
  const verdict: CoverageVerdict = {
    goalId: goal.id,
    objective: goal.objective,
    status: 'uncertain',
    reason: '',
    evidence: uniqueEvidence(verdicts),
    verdicts,
  };
  if (input.requirementId !== undefined) verdict.requirementId = input.requirementId;
  if (input.scope !== undefined) verdict.scope = input.scope;

  const blocked = verdicts.filter((item) => item.status === 'blocked');
  if (blocked.length > 0) {
    verdict.status = 'blocked';
    verdict.reason = blocked[0].reason;
    return verdict;
  }

  const failed = verdicts.filter((item) => item.status === 'fail');
  if (failed.length > 0) {
    verdict.status = 'not-found';
    verdict.reason =
      '在搜索范围内没找到符合 PRD 的表现（' +
      failed.length +
      '/' +
      verdicts.length +
      ' 条判据不通过）：' +
      failed.map((item) => item.reason).join('；');
    return verdict;
  }

  const uncertain = verdicts.filter((item) => item.status === 'uncertain');
  if (uncertain.length > 0) {
    verdict.status = 'uncertain';
    verdict.reason =
      '有 ' + uncertain.length + '/' + verdicts.length + ' 条判据判不了：' +
      uncertain.map((item) => item.reason).join('；');
    return verdict;
  }

  verdict.status = 'verified';
  verdict.reason = '全部 ' + verdicts.length + ' 条判据通过';
  return verdict;
}

/** 一次目标复核：judgePoint → coverageOf。 */
export async function judgeGoal(
  input: GoalJudgeInput,
  vision?: VisionJudge,
): Promise<CoverageVerdict> {
  const verdicts = await judgePoint(
    {
      runId: input.runId,
      point: verificationPointOf(input.goal),
      observation: input.observation,
      errorPatterns: input.errorPatterns,
    },
    vision,
  );
  const mapped: Parameters<typeof coverageOf>[0] = { goal: input.goal, verdicts };
  if (input.scope !== undefined) mapped.scope = input.scope;
  if (input.requirementId !== undefined) mapped.requirementId = input.requirementId;
  return coverageOf(mapped);
}

/** 报告文案：四态固定中文名，避免每处各写一套。 */
export function coverageLabel(status: CoverageStatus): string {
  switch (status) {
    case 'verified':
      return '已验证';
    case 'not-found':
      return '未找到（不等于未实现）';
    case 'blocked':
      return '受阻';
    case 'uncertain':
      return '判不了';
  }
}

