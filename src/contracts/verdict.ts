/**
 * 结论契约（docs/05 §2.5）。
 *
 * judge 只产出本类型，report 只消费本类型；两者都不碰设备。
 */

/** 结论状态。blocked = 没跑到（前置失败），uncertain = 判不了（证据不足）。 */
export type VerdictStatus = 'pass' | 'fail' | 'blocked' | 'uncertain';

/** 一条断言在一次运行里的判定结果。 */
export interface Verdict {
  pointId: string;
  assertionId: string;
  runId: string;
  status: VerdictStatus;
  /** 0–1，确定性断言恒为 1 */
  confidence: number;
  /** 人话理由 */
  reason: string;
  /** 证据文件路径列表 */
  evidence: string[];
}
