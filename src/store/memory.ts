/**
 * 探索记忆（docs/05 §3.11）。
 *
 * 目录：`<memoryDir>/<bundleName>/<netEnv>/`，三个文件各管一件事：
 *   pages.json     页面指纹 → 标题 / 访问次数（跨轮知道「去过哪些页」）
 *   dead-ends.json 动作键 → 为什么走死（决策时跳过）
 *   goals.json     目标 hash → 成功路径（同目标第二轮逐步重放）
 *
 * 边界：
 * - 只写「达成」的路径；失败只写 dead-ends，防止把失败当经验
 * - 按包名 + 环境分文件：换环境 / 换 App 不串味
 * - 只影响「先试哪条路」，不改变判据（判据仍由 successCriteria 决定）
 * - 不存截图 / 布局树 / 结论：截图按 runId 在 data/runs/，结论每轮由 judge 重判
 * - 重放逐步校验 nextSignature：对不上就从断点退回模型，不整条硬套（docs/09 R28）
 *
 * store 只存取、不解释（docs/04 §4.1）：action 原样落盘，执行前由 cli 用
 * target 的 parseAction 校验；本文件不 import target。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export interface MemoryPage {
  /** 页面标题（顶部第一段文案，纯启发式，只做标签） */
  title?: string;
  /** 第一次进入这个页面的动作键 */
  entryAction?: string;
  firstSeenAt: string;
  visits: number;
}

/** 死路的类别（闭集，docs/05 §3.11）：guard-blocked 语义是「到不了」，不参与候选过滤。 */
export type MemoryDeadEndKind = 'no-change' | 'off-app' | 'error' | 'guard-blocked' | 'unknown';

export interface MemoryDeadEnd {
  /** 老数据没有这个字段，读的时候按 unknown 处理 */
  kind: MemoryDeadEndKind;
  reason: string;
  pageSignature: string;
  seenAt: string;
  count: number;
}

/** 一步的结果：只记「页面变了 / 没变」，不记判据结论。 */
export type MemoryStepResult = 'ok' | 'no-change';

export interface MemoryGoalStep {
  /** 执行这个动作前的页面指纹：指纹不一致就不重放 */
  pageSignature: string;
  /** 动作原样落盘；store 不解释，执行前由 cli 用 target 的 parseAction 校验 */
  action: unknown;
  /** 执行后到达的页面指纹：重放时逐步校验，不一致就从断点退回模型 */
  nextSignature?: string;
  /** 动作键（tapText:结算 / scroll:down）：与 dead-ends 同键，便于对账 */
  actionKey?: string;
  /** 这一步当时的结果：ok（页面变了）/ no-change（页面没变） */
  result?: MemoryStepResult;
  /** 执行后页面的标题（没有标题就不写）：让记忆单独可读，不用回查 pages.json */
  observed?: string;
  /** 模型当时的理由：只读，不参与决策（防止旧理由污染新判断） */
  why?: string;
}

export interface MemoryGoal {
  objective: string;
  path: MemoryGoalStep[];
  /** 只有达成才写；字段固定 true，读的时候能一眼看出这是成功路径 */
  achieved: true;
  evidence: string[];
  at: string;
}

export interface MemorySnapshot {
  pages: Record<string, MemoryPage>;
  deadEnds: Record<string, MemoryDeadEnd>;
  goals: Record<string, MemoryGoal>;
}

export const MEMORY_FILES = {
  pages: 'pages.json',
  deadEnds: 'dead-ends.json',
  goals: 'goals.json',
} as const;

const DEAD_END_KINDS: readonly MemoryDeadEndKind[] = [
  'no-change',
  'off-app',
  'error',
  'guard-blocked',
  'unknown',
];

const STEP_RESULTS: readonly MemoryStepResult[] = ['ok', 'no-change'];

/** 死路键：同一页面上的同一个动作。 */
export function deadEndKey(pageSignature: string, actionKey: string): string {
  return pageSignature + '|' + actionKey;
}

/** 目标键：同一句话 / 同一条需求必须命中同一条路径。 */
export function goalKey(objective: string): string {
  return createHash('sha256').update(objective.trim()).digest('hex').slice(0, 16);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('记忆文件结构不对（' + path + ' 必须是对象）：删掉它重跑');
  return value;
}

function asString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('记忆文件缺字段（' + path + '）：删掉它重跑');
  }
  return value;
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('记忆文件字段类型不对（' + path + ' 必须是数字）：删掉它重跑');
  }
  return value;
}

function isDeadEndKind(value: string): value is MemoryDeadEndKind {
  return (DEAD_END_KINDS as readonly string[]).includes(value);
}

/** 老数据没有 kind：按 unknown 处理，下次写回时补上（不因为升级丢经验）。 */
function asDeadEndKind(value: unknown, path: string): MemoryDeadEndKind {
  if (value === undefined) return 'unknown';
  if (typeof value !== 'string' || !isDeadEndKind(value)) {
    throw new Error(
      '记忆文件字段不认识（' + path + ' 必须是 ' + DEAD_END_KINDS.join(' / ') + '）：删掉它重跑',
    );
  }
  return value;
}

function isStepResult(value: string): value is MemoryStepResult {
  return (STEP_RESULTS as readonly string[]).includes(value);
}

function asStepResult(value: unknown, path: string): MemoryStepResult {
  if (typeof value !== 'string' || !isStepResult(value)) {
    throw new Error(
      '记忆文件字段不认识（' + path + ' 必须是 ' + STEP_RESULTS.join(' / ') + '）：删掉它重跑',
    );
  }
  return value;
}

function parsePages(raw: unknown): Record<string, MemoryPage> {
  const record = asRecord(raw, MEMORY_FILES.pages);
  const pages: Record<string, MemoryPage> = {};
  for (const [signature, value] of Object.entries(record)) {
    const item = asRecord(value, MEMORY_FILES.pages + '.' + signature);
    const page: MemoryPage = {
      firstSeenAt: asString(item.firstSeenAt, MEMORY_FILES.pages + '.' + signature + '.firstSeenAt'),
      visits: asNumber(item.visits, MEMORY_FILES.pages + '.' + signature + '.visits'),
    };
    if (item.title !== undefined) page.title = asString(item.title, MEMORY_FILES.pages + '.' + signature + '.title');
    if (item.entryAction !== undefined) {
      page.entryAction = asString(item.entryAction, MEMORY_FILES.pages + '.' + signature + '.entryAction');
    }
    pages[signature] = page;
  }
  return pages;
}

function parseDeadEnds(raw: unknown): Record<string, MemoryDeadEnd> {
  const record = asRecord(raw, MEMORY_FILES.deadEnds);
  const deadEnds: Record<string, MemoryDeadEnd> = {};
  for (const [key, value] of Object.entries(record)) {
    const item = asRecord(value, MEMORY_FILES.deadEnds + '.' + key);
    deadEnds[key] = {
      kind: asDeadEndKind(item.kind, MEMORY_FILES.deadEnds + '.' + key + '.kind'),
      reason: asString(item.reason, MEMORY_FILES.deadEnds + '.' + key + '.reason'),
      pageSignature: asString(item.pageSignature, MEMORY_FILES.deadEnds + '.' + key + '.pageSignature'),
      seenAt: asString(item.seenAt, MEMORY_FILES.deadEnds + '.' + key + '.seenAt'),
      count: asNumber(item.count, MEMORY_FILES.deadEnds + '.' + key + '.count'),
    };
  }
  return deadEnds;
}

/**
 * 路径里的 action 只校验「是对象」：store 不解释动作（docs/04 §4.1）。
 * 真正执行前由 cli 用 target 的 parseAction 校验，结构不对就退回模型决策。
 */
function parseGoals(raw: unknown): Record<string, MemoryGoal> {
  const record = asRecord(raw, MEMORY_FILES.goals);
  const goals: Record<string, MemoryGoal> = {};
  for (const [key, value] of Object.entries(record)) {
    const path = MEMORY_FILES.goals + '.' + key;
    const item = asRecord(value, path);
    if (!Array.isArray(item.path)) throw new Error('记忆文件缺字段（' + path + '.path）：删掉它重跑');
    const steps: MemoryGoalStep[] = item.path.map((step, index) => {
      const stepPath = path + '.path[' + index + ']';
      const entry = asRecord(step, stepPath);
      if (!isRecord(entry.action)) {
        throw new Error('记忆文件缺字段（' + stepPath + '.action）：删掉它重跑');
      }
      const parsed: MemoryGoalStep = {
        pageSignature: asString(entry.pageSignature, stepPath + '.pageSignature'),
        action: entry.action,
      };
      if (entry.nextSignature !== undefined) {
        parsed.nextSignature = asString(entry.nextSignature, stepPath + '.nextSignature');
      }
      if (entry.actionKey !== undefined) {
        parsed.actionKey = asString(entry.actionKey, stepPath + '.actionKey');
      }
      if (entry.result !== undefined) {
        parsed.result = asStepResult(entry.result, stepPath + '.result');
      }
      if (entry.observed !== undefined) {
        parsed.observed = asString(entry.observed, stepPath + '.observed');
      }
      if (entry.why !== undefined) parsed.why = asString(entry.why, stepPath + '.why');
      return parsed;
    });
    if (!Array.isArray(item.evidence)) throw new Error('记忆文件缺字段（' + path + '.evidence）：删掉它重跑');
    goals[key] = {
      objective: asString(item.objective, path + '.objective'),
      path: steps,
      achieved: true,
      evidence: item.evidence.map((entry, index) => asString(entry, path + '.evidence[' + index + ']')),
      at: asString(item.at, path + '.at'),
    };
  }
  return goals;
}

async function readJson(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error('读记忆文件失败（' + path + '）：' + reason + '；删掉它重跑');
  }
}

export class MemoryStore {
  constructor(private readonly dir: string) {}

  /** 目录里三个文件都读一遍；缺文件当空，结构不对直接报错（不静默丢经验）。 */
  async load(): Promise<MemorySnapshot> {
    const [pages, deadEnds, goals] = await Promise.all([
      readJson(join(this.dir, MEMORY_FILES.pages)),
      readJson(join(this.dir, MEMORY_FILES.deadEnds)),
      readJson(join(this.dir, MEMORY_FILES.goals)),
    ]);
    return {
      pages: pages === undefined ? {} : parsePages(pages),
      deadEnds: deadEnds === undefined ? {} : parseDeadEnds(deadEnds),
      goals: goals === undefined ? {} : parseGoals(goals),
    };
  }

  /** 三个文件一起写：单机单人，不需要增量事务。返回写出的路径。 */
  async save(snapshot: MemorySnapshot): Promise<string[]> {
    await mkdir(this.dir, { recursive: true });
    const files: Array<[string, unknown]> = [
      [MEMORY_FILES.pages, snapshot.pages],
      [MEMORY_FILES.deadEnds, snapshot.deadEnds],
      [MEMORY_FILES.goals, snapshot.goals],
    ];
    const paths: string[] = [];
    for (const [name, data] of files) {
      const path = join(this.dir, name);
      await writeFile(path, JSON.stringify(data, null, 2), 'utf8');
      paths.push(path);
    }
    return paths;
  }
}

