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
  CoverageAnchor,
  CoverageScope,
  CoverageStatus,
  CoverageVerdict,
  GoalSpec,
  LayoutNode,
  VerificationPoint,
  Verdict,
} from '../contracts/index.js';
import { matchSelector } from '../selector/index.js';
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

/**
 * 目标点名页面 / 状态的启发式：objective 里出现「页」或「态」。
 * 只用于「该有锚点却没有」的提示，不参与判据（docs/09 R25）。
 */
const PAGE_NAMING = /[页态]/;

/**
 * 判据锚点校验（docs/05 §3.12 / docs/09 R25）：确定性，不调模型。
 *
 * - 有 anchor：在布局树里找 anchor.element，找到 pass，找不到 miss
 * - 没 anchor 但目标点名页面 / 状态：missing（解析漏了，verified 不可信）
 * - 没 anchor 也没点名页面：不产出（undefined，老数据行为不变）
 */
export function checkAnchor(goal: GoalSpec, layout: LayoutNode | null): CoverageAnchor | undefined {
  const anchor = goal.anchor;
  if (anchor === undefined) {
    if (!PAGE_NAMING.test(goal.objective)) return undefined;
    return {
      status: 'missing',
      reason: '目标点名了页面 / 状态，解析却没给判据锚点',
    };
  }
  if (layout === null) {
    return {
      page: anchor.page,
      element: anchor.element,
      status: 'miss',
      reason: '拿不到布局树：无法确认当前在「' + anchor.page + '」',
    };
  }
  const hits = matchSelector(layout, { text: anchor.element });
  return hits.length > 0
    ? {
        page: anchor.page,
        element: anchor.element,
        status: 'pass',
        reason: '当前页面有「' + anchor.element + '」：确认在「' + anchor.page + '」',
      }
    : {
        page: anchor.page,
        element: anchor.element,
        status: 'miss',
        reason: '当前页面没有「' + anchor.element + '」：不能确认在「' + anchor.page + '」',
      };
}

/** 一轮里见过的页面文案（唯一性抽检输入）：只存文案，不存布局树。 */
export interface PageTexts {
  signature: string;
  title?: string;
  texts: string[];
}

/** 抽检结果里最多列几个页面：报告要能读，不是流水账。 */
const UNIQUENESS_PAGE_LIMIT = 5;

/**
 * 锚点唯一性抽检（docs/05 §3.12 / docs/09 R25）：只提示，不改结论。
 *
 * 锚点 pass 只证明「当前页有它」，证明不了「只有这一页有它」。
 * 用本轮见过的所有页面文案回查：≥2 个页面都有 → shared，并列出这些页面。
 */
export function withAnchorUniqueness(verdict: CoverageVerdict, pages: PageTexts[]): CoverageVerdict {
  const anchor = verdict.anchor;
  if (anchor === undefined || anchor.status !== 'pass') return verdict;
  const element = anchor.element;
  if (element === undefined) return verdict;
  if (pages.length === 0) return { ...verdict, anchor: { ...anchor, uniqueness: 'unknown' } };
  // 同一页面会被观察多次（每步一次），必须先按指纹去重：否则「本页出现 3 次」会被误判成「3 个页面都有」
  const seen = new Set<string>();
  const uniquePages = pages.filter((page) => {
    if (seen.has(page.signature)) return false;
    seen.add(page.signature);
    return true;
  });
  const hits = uniquePages.filter((page) => page.texts.some((text) => text.includes(element)));
  if (hits.length <= 1) return { ...verdict, anchor: { ...anchor, uniqueness: 'unique' } };
  return {
    ...verdict,
    anchor: {
      ...anchor,
      uniqueness: 'shared',
      sharedPages: hits.slice(0, UNIQUENESS_PAGE_LIMIT).map((page) => page.title ?? page.signature.slice(0, 8)),
    },
  };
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
  /** 判据锚点结论：verified 但锚点不是 pass 时降级为 uncertain（docs/09 R25） */
  anchor?: CoverageAnchor;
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
  if (input.anchor !== undefined) verdict.anchor = input.anchor;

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
  // 判据全过但锚点没命中：判据可能是在别的页面上通过的，不给假 verified（docs/09 R25）
  if (input.anchor !== undefined && input.anchor.status !== 'pass') {
    verdict.status = 'uncertain';
    verdict.reason =
      '判据全部通过，但' + input.anchor.reason + '——判据可能是在别的页面上通过的（docs/09 R25）';
  }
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
  const anchor = checkAnchor(input.goal, input.observation.layout);
  if (anchor !== undefined) mapped.anchor = anchor;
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

