/**
 * 数据态知识库（docs/05 §3.5）。
 *
 * 为什么放在 store：docs/04 §4.1 把「记忆」划给 store（存量 src/memory/* 的迁移目标）。
 * 这里只存取、不解释——不认识 uri 含义，也不判断状态对不对。
 *
 * 文件：<dir>/<bundleName>.json，一个应用一个文件。
 * 脏数据一律抛错并指出字段：知识库是长期积累的，静默忽略一条坏记录等于下次跑错状态。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * 构造方式：
 * - uri = 端上深链（aa start -U）
 * - web = H5 页面地址，由调用方按 APP_WEB_DEEPLINK 模板包成深链
 * - manual = 人工摆状态
 */
export type DataStateHow =
  | { kind: 'uri'; uri: string }
  | { kind: 'web'; url: string }
  | { kind: 'manual'; steps: string };

export interface DataStateEntry {
  /** 定点 dataState 引用的 id */
  id: string;
  /** 人话页面名，便于人工核对 */
  page: string;
  description: string;
  how: DataStateHow;
  /**
   * 构造后校验「真的到页了」：布局树里应出现的文案（docs/05 §3.5）。
   * 找不到 = 命令成功但页面没换，判 blocked 而不是 fail。
   */
  expectText?: string;
  /** 最后一次真机构造成功的时间（demo:run 回写，自更新） */
  verifiedAt?: string;
  /** 谁写的：manual / run:<runId> */
  source: string;
}

export interface StateFile {
  bundleName: string;
  updatedAt: string;
  states: DataStateEntry[];
}

/** 知识库文件不合法：path 指明是哪个字段，便于人工修 JSON。 */
export class StateSchemaError extends Error {
  readonly path: string;

  constructor(path: string, reason: string) {
    super(path + '：' + reason);
    this.name = 'StateSchemaError';
    this.path = path;
  }
}

function fail(path: string, reason: string): never {
  throw new StateSchemaError(path, reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(path, '必须是对象');
  return value;
}

function asString(value: unknown, path: string): string {
  if (typeof value !== 'string') fail(path, '必须是字符串');
  if (value.trim() === '') fail(path, '不许为空字符串');
  return value;
}

function parseHow(value: unknown, path: string): DataStateHow {
  const raw = asRecord(value, path);
  const kind = asString(raw.kind, path + '.kind');
  if (kind === 'uri') return { kind, uri: asString(raw.uri, path + '.uri') };
  if (kind === 'web') return { kind, url: asString(raw.url, path + '.url') };
  if (kind === 'manual') return { kind, steps: asString(raw.steps, path + '.steps') };
  return fail(path + '.kind', '只能是 uri / web / manual，实际是 ' + kind);
}

function parseEntry(value: unknown, path: string): DataStateEntry {
  const raw = asRecord(value, path);
  const entry: DataStateEntry = {
    id: asString(raw.id, path + '.id'),
    page: asString(raw.page, path + '.page'),
    description: asString(raw.description, path + '.description'),
    how: parseHow(raw.how, path + '.how'),
    source: asString(raw.source, path + '.source'),
  };
  if (raw.verifiedAt !== undefined) entry.verifiedAt = asString(raw.verifiedAt, path + '.verifiedAt');
  if (raw.expectText !== undefined) entry.expectText = asString(raw.expectText, path + '.expectText');
  return entry;
}

/** 校验一坨未知数据是不是合法的知识库文件（读盘入口，docs/09 Q8 同款要求）。 */
export function parseStateFile(raw: unknown, path: string): StateFile {
  const record = asRecord(raw, path);
  const statesRaw = record.states;
  if (!Array.isArray(statesRaw)) fail(path + '.states', '必须是数组');
  const states = statesRaw.map((item, index) => parseEntry(item, path + '.states[' + index + ']'));
  const seen = new Set<string>();
  for (const entry of states) {
    if (seen.has(entry.id)) fail(path + '.states', 'id 重复：' + entry.id);
    seen.add(entry.id);
  }
  return {
    bundleName: asString(record.bundleName, path + '.bundleName'),
    updatedAt: asString(record.updatedAt, path + '.updatedAt'),
    states,
  };
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/** 数据态知识库读写。文件不存在 = 空库（第一次用不该报错）。 */
export class StateStore {
  private readonly dir: string;
  private readonly bundleName: string;

  constructor(dir: string, bundleName: string) {
    this.dir = dir;
    this.bundleName = bundleName;
  }

  /** 知识库文件路径：报错信息里要打印它，人才能知道去哪补。 */
  get filePath(): string {
    return join(this.dir, this.bundleName + '.json');
  }

  async load(): Promise<DataStateEntry[]> {
    return (await this.read()).states;
  }

  async find(id: string): Promise<DataStateEntry | undefined> {
    const states = await this.load();
    return states.find((entry) => entry.id === id);
  }

  /** 登记或覆盖一条；同 id 覆盖（构造方式变了就改这条，不新增）。 */
  async upsert(entry: DataStateEntry): Promise<void> {
    const file = await this.read();
    const index = file.states.findIndex((item) => item.id === entry.id);
    if (index === -1) file.states.push(entry);
    else file.states[index] = entry;
    await this.write(file);
  }

  /** 删一条；返回是否真的删掉了。 */
  async remove(id: string): Promise<boolean> {
    const file = await this.read();
    const kept = file.states.filter((entry) => entry.id !== id);
    if (kept.length === file.states.length) return false;
    file.states = kept;
    await this.write(file);
    return true;
  }

  /** 真机构造成功后的自更新：记下时间与来源，下次不用重新确认。 */
  async markVerified(id: string, runId: string): Promise<void> {
    const file = await this.read();
    const entry = file.states.find((item) => item.id === id);
    if (entry === undefined) return;
    entry.verifiedAt = new Date().toISOString();
    entry.source = 'run:' + runId;
    await this.write(file);
  }

  private async read(): Promise<StateFile> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isNotFound(error)) return { bundleName: this.bundleName, updatedAt: new Date().toISOString(), states: [] };
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new StateSchemaError(this.filePath, '不是合法 JSON：' + reason);
    }
    return parseStateFile(raw, this.filePath);
  }

  private async write(file: StateFile): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    file.updatedAt = new Date().toISOString();
    await writeFile(this.filePath, JSON.stringify(file, null, 2) + '\n', 'utf8');
  }
}

