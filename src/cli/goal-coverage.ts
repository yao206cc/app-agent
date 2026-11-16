/**
 * 覆盖报告（docs/05 §3.12）。
 *
 * 只做投影：结论由 judge 产出，这里只负责落盘形状与控制台排版。
 * 文案铁律：not-found 只能写「在 N 个页面 / M 条路径内没找到」，不许写「功能没做」（docs/09 R22）。
 */
import type {
  CoverageReport,
  CoverageStatus,
  CoverageVerdict,
  Requirement,
  RequirementCoverage,
} from '../contracts/index.js';
import { coverageLabel } from '../judge/coverage.js';
import { logger } from '../logger/index.js';

const STATUS_ORDER: CoverageStatus[] = ['verified', 'not-found', 'blocked', 'uncertain'];

export interface CoverageReportInput {
  runId: string;
  bundleName: string;
  netEnv?: string;
  source: { kind: 'goal' | 'prd'; ref: string };
  goals: CoverageVerdict[];
  /** PRD 拆条结果：给了就同时产出需求级矩阵（manual 需求也不丢） */
  requirements?: Requirement[];
}

export function buildCoverageReport(input: CoverageReportInput): CoverageReport {
  const report: CoverageReport = {
    runId: input.runId,
    generatedAt: new Date().toISOString(),
    bundleName: input.bundleName,
    source: input.source,
    goals: input.goals,
  };
  if (input.netEnv !== undefined) report.netEnv = input.netEnv;
  if (input.requirements !== undefined && input.requirements.length > 0) {
    report.requirements = input.requirements;
    report.requirementCoverage = buildRequirementCoverage(input.requirements, input.goals);
  }
  return report;
}

/** 子目标状态聚合成需求状态：全部 verified 才算 verified，其余按最坏情况收敛。 */
function aggregateStatus(statuses: CoverageStatus[]): CoverageStatus {
  if (statuses.every((status) => status === 'verified')) return 'verified';
  if (statuses.includes('blocked')) return 'blocked';
  if (statuses.includes('not-found')) return 'not-found';
  return 'uncertain';
}

/**
 * 每条 PRD 需求都要有一行结论：
 * - manual：没有目标，固定 uncertain（需人工判断），不许静默消失
 * - 非 manual 但没拆出目标：blocked（拆条缺失）
 * - 有目标：按子目标状态聚合
 */
function buildRequirementCoverage(
  requirements: Requirement[],
  goals: CoverageVerdict[],
): RequirementCoverage[] {
  return requirements.map((requirement) => {
    const matched = goals.filter((goal) => goal.requirementId === requirement.id);
    if (matched.length === 0) {
      if (requirement.verifiability === 'manual') {
        return {
          requirementId: requirement.id,
          status: 'uncertain',
          goalIds: [],
          reason: 'PRD 标为 manual：需人工判断',
        };
      }
      return {
        requirementId: requirement.id,
        status: 'blocked',
        goalIds: [],
        reason: '未生成可探索目标（拆条缺失）',
      };
    }
    return {
      requirementId: requirement.id,
      status: aggregateStatus(matched.map((goal) => goal.status)),
      goalIds: matched.map((goal) => goal.goalId),
      reason: matched.map((goal) => goal.goalId + '=' + goal.status).join(' / '),
    };
  });
}

function countOf(goals: CoverageVerdict[], status: CoverageStatus): number {
  return goals.filter((goal) => goal.status === status).length;
}

function describeScope(verdict: CoverageVerdict): string {
  const scope = verdict.scope;
  if (scope === undefined) return '（没有搜索范围：结论无效，需重跑）';
  const actions = scope.actions.length === 0 ? '无' : scope.actions.join(', ');
  const recoveries = scope.recoveries === undefined ? '' : ' / 自恢复 ' + scope.recoveries + ' 次';
  return '搜索范围：' + scope.steps + ' 步 / ' + scope.pages + ' 个页面 / 试过 ' + actions + recoveries;
}

/** 判据锚点一行：verified 但锚点没命中时，这里必须能看出「判据是在哪判的」（docs/09 R25）。 */
function describeAnchor(verdict: CoverageVerdict): string | undefined {
  const anchor = verdict.anchor;
  if (anchor === undefined) return undefined;
  let label = anchor.status === 'pass' ? '通过' : anchor.status === 'miss' ? '未命中' : '缺失';
  if (anchor.status === 'pass') {
    if (anchor.uniqueness === 'shared') {
      label = '通过 · 多页都有：' + (anchor.sharedPages ?? []).join('、');
    } else if (anchor.uniqueness === 'unique') {
      label = '通过 · 唯一';
    }
  }
  const where =
    anchor.page === undefined
      ? '（未声明页面）'
      : anchor.page + (anchor.element === undefined ? '' : ' · ' + anchor.element);
  return '锚点：' + where + '（' + label + '）';
}

/** 控制台覆盖矩阵：一行一条目标，四态固定中文名。 */
export function printCoverage(report: CoverageReport): void {
  logger.info('覆盖结论：' + report.goals.length + ' 条目标（来源 ' + report.source.ref + '）');
  report.goals.forEach((verdict, index) => {
    logger.info(
      '  ' +
        (index + 1) +
        '. [' +
        coverageLabel(verdict.status) +
        '] ' +
        verdict.goalId +
        ' · ' +
        verdict.objective,
    );
    logger.info('     原因：' + verdict.reason);
    // blocked 的触发条件明细（步数上限 / 被挡入口 / 判据不通过）：主因在 reason，明细逐行展开
    for (const detail of verdict.details ?? []) logger.info('     · ' + detail);
    const anchorLine = describeAnchor(verdict);
    if (anchorLine !== undefined) logger.info('     ' + anchorLine);
    if (verdict.status !== 'verified') {
      logger.info('     ' + describeScope(verdict));
    }
    logger.info('     证据：' + (verdict.evidence.length === 0 ? '无' : verdict.evidence.length + ' 个文件'));
  });
  const summary = STATUS_ORDER.map((status) => coverageLabel(status) + ' ' + countOf(report.goals, status)).join(
    ' / ',
  );
  logger.info('汇总：' + summary);
  const anchorIssues = report.goals.filter(
    (verdict) => verdict.anchor !== undefined && verdict.anchor.status !== 'pass',
  ).length;
  if (anchorIssues > 0) {
    logger.info('锚点问题：' + anchorIssues + ' 条（判据可能不是在目标页面上通过的，见 docs/09 R25）');
  }
  const sharedAnchors = report.goals.filter((verdict) => verdict.anchor?.uniqueness === 'shared').length;
  if (sharedAnchors > 0) {
    logger.info('锚点不唯一：' + sharedAnchors + ' 条（判据可能不是该页独有，建议人工复核）');
  }

  const matrix = report.requirementCoverage;
  if (matrix === undefined || matrix.length === 0) return;
  const byId = new Map((report.requirements ?? []).map((requirement) => [requirement.id, requirement]));
  logger.info('需求覆盖：' + matrix.length + ' 条（每条 PRD 需求都有结论，manual 不静默丢）');
  matrix.forEach((row, index) => {
    const requirement = byId.get(row.requirementId);
    const meta =
      requirement === undefined
        ? ''
        : ' · ' + requirement.priority + ' · ' + requirement.verifiability;
    logger.info(
      '  ' +
        (index + 1) +
        '. [' +
        coverageLabel(row.status) +
        '] ' +
        row.requirementId +
        meta +
        ' · 目标 ' +
        row.goalIds.length +
        ' 条',
    );
    if (requirement !== undefined) logger.info('     需求：' + requirement.expectation);
    logger.info('     原因：' + row.reason);
  });
}

