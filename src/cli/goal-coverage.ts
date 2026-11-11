/**
 * 覆盖报告（docs/05 §3.12）。
 *
 * 只做投影：结论由 judge 产出，这里只负责落盘形状与控制台排版。
 * 文案铁律：not-found 只能写「在 N 个页面 / M 条路径内没找到」，不许写「功能没做」（docs/09 R22）。
 */
import type { CoverageReport, CoverageStatus, CoverageVerdict } from '../contracts/index.js';
import { coverageLabel } from '../judge/coverage.js';
import { logger } from '../logger/index.js';

const STATUS_ORDER: CoverageStatus[] = ['verified', 'not-found', 'blocked', 'uncertain'];

export interface CoverageReportInput {
  runId: string;
  bundleName: string;
  netEnv?: string;
  source: { kind: 'goal' | 'prd'; ref: string };
  goals: CoverageVerdict[];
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
  return report;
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
    if (verdict.status === 'not-found' || verdict.status === 'uncertain') {
      logger.info('     ' + describeScope(verdict));
    }
    logger.info('     证据：' + (verdict.evidence.length === 0 ? '无' : verdict.evidence.length + ' 个文件'));
  });
  const summary = STATUS_ORDER.map((status) => coverageLabel(status) + ' ' + countOf(report.goals, status)).join(
    ' / ',
  );
  logger.info('汇总：' + summary);
}

