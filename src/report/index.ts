/**
 * 报告投影（docs/08 §三 阶段 4）。
 *
 * 只读结论，做投影：不重新判定、不补结论（docs/04 §4.1）。
 * 输出 Markdown，证据用相对路径，人眼能点开复核。
 */
import type { Verdict, VerdictStatus } from '../contracts/index.js';

export interface ReportPoint {
  pointId: string;
  title: string;
  priority: 'P0' | 'P1' | 'P2';
  verdicts: Verdict[];
}

export interface ReportInput {
  runId: string;
  device: string;
  bundleName: string;
  startedAt: string;
  finishedAt?: string;
  points: ReportPoint[];
}

const STATUS_LABEL: Record<VerdictStatus, string> = {
  pass: '通过',
  fail: '失败',
  blocked: '阻塞',
  uncertain: '判不了',
};

/**
 * 一条定点的结论：有 fail 就是 fail，否则有 blocked 就是 blocked，
 * 再否则有 uncertain 就是 uncertain，全 pass 才 pass。
 * 顺序不能反：把「阻塞」说成「失败」会让人去查不存在的 bug。
 */
export function summarize(verdicts: Verdict[]): VerdictStatus {
  if (verdicts.length === 0) return 'uncertain';
  if (verdicts.some((verdict) => verdict.status === 'fail')) return 'fail';
  if (verdicts.some((verdict) => verdict.status === 'blocked')) return 'blocked';
  if (verdicts.some((verdict) => verdict.status === 'uncertain')) return 'uncertain';
  return 'pass';
}

function countBy(points: ReportPoint[], status: VerdictStatus): number {
  return points.filter((point) => summarize(point.verdicts) === status).length;
}

function renderPoint(point: ReportPoint): string[] {
  const status = summarize(point.verdicts);
  const lines = [
    '### [' + point.priority + '] ' + point.pointId + ' · ' + point.title,
    '',
    '结论：**' + STATUS_LABEL[status] + '**（' + status + '）',
    '',
    '| 断言 | 结论 | 理由 | 证据 |',
    '|---|---|---|---|',
  ];
  for (const verdict of point.verdicts) {
    const evidence = verdict.evidence.length === 0 ? '—' : verdict.evidence.join('<br>');
    lines.push(
      '| ' +
        verdict.assertionId +
        ' | ' +
        STATUS_LABEL[verdict.status] +
        ' | ' +
        verdict.reason +
        ' | ' +
        evidence +
        ' |',
    );
  }
  lines.push('');
  return lines;
}

export function renderMarkdown(input: ReportInput): string {
  const lines = [
    '# 定点验证报告 · ' + input.runId,
    '',
    '- 设备：' + input.device,
    '- 应用：' + input.bundleName,
    '- 开始：' + input.startedAt,
    '- 结束：' + (input.finishedAt ?? '（未收尾）'),
    '- 定点：' + input.points.length + ' 条',
    '',
    '## 汇总',
    '',
    '| 结论 | 条数 |',
    '|---|---|',
  ];
  for (const status of ['pass', 'fail', 'blocked', 'uncertain'] as const) {
    lines.push('| ' + STATUS_LABEL[status] + ' | ' + countBy(input.points, status) + ' |');
  }
  lines.push('', '| 定点 | 优先级 | 结论 | 断言数 |', '|---|---|---|---|');
  for (const point of input.points) {
    lines.push(
      '| ' +
        point.pointId +
        ' | ' +
        point.priority +
        ' | ' +
        STATUS_LABEL[summarize(point.verdicts)] +
        ' | ' +
        point.verdicts.length +
        ' |',
    );
  }
  lines.push('', '## 明细', '');
  for (const point of input.points) lines.push(...renderPoint(point));
  return lines.join('\n');
}
