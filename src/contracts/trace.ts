/**
 * 运行日志事件（docs/05 §3.10）。
 *
 * 一条事件 = 一行 `trace.jsonl`。字段是扁平的可选集合，按 `kind` 取用：
 * 不做判别联合，是因为落盘要稳定、加字段不能改历史文件的形状。
 */
export type TraceKind =
  | 'run.start'
  | 'preflight'
  | 'guard.relax'
  | 'observe'
  | 'llm.request'
  | 'llm.response'
  | 'llm.error'
  | 'action'
  | 'anomaly'
  | 'offapp.enter'
  | 'offapp.exit'
  | 'goal.start'
  | 'goal.claim'
  | 'goal.verdict'
  | 'memory.hit'
  | 'memory.miss'
  | 'memory.write'
  | 'vision.fallback'
  | 'recover.start'
  | 'recover.ok'
  | 'recover.fail'
  | 'run.end';

export interface TraceEvent {
  /** ISO 8601 */
  ts: string;
  /** 单轮内单调递增，从 1 开始 */
  seq: number;
  kind: TraceKind;
  step?: number;
  /** 页面指纹 */
  page?: string;
  layoutNodes?: number;
  ms?: number;
  changed?: boolean;
  ok?: boolean;
  error?: string;
  detail?: string;
  model?: string;
  promptHash?: string;
  promptChars?: number;
  responseChars?: number;
  reasoningChars?: number;
  images?: number;
  tokens?: number;
  candidates?: number;
  /** 动作键或人话描述（tapText:我的 / key:back） */
  action?: string;
  anomaly?: string;
  /** 仅 LLM_TRACE=full 时存在：完整 prompt / 回复 / 思考 */
  system?: string;
  user?: string;
  response?: string;
  reasoning?: string;
}

/** 事件草稿：ts / seq 由落盘方补，调用方只管内容。 */
export type TraceDraft = Omit<TraceEvent, 'ts' | 'seq'>;

/** 事件出口。store 负责写文件，inference / runner 只发事件（docs/04 §4.1）。 */
export type TraceSink = (draft: TraceDraft) => void;
