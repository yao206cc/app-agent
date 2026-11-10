/**
 * 定点运行时校验（docs/09 Q8 / R11）。
 *
 * 为什么需要：TS 类型只在编译期存在，PRD 解析出来的 JSON 是脏数据。
 * 不校验就会带着缺字段的定点一路跑到设备上，报错位置离真相很远。
 * 调用点限定三个入口：target（PRD / 手写）、perception（模型输出）、store（读盘）。
 */
import type {
  Assertion,
  ElementSelector,
  PlannedAction,
  Point,
  VerificationPoint,
} from '../contracts/index.js';

/** 校验失败：path 指明是第几条定点的哪个字段，便于把错误指回模型输出。 */
export class PointSchemaError extends Error {
  readonly path: string;

  constructor(path: string, reason: string) {
    super(path + '：' + reason);
    this.name = 'PointSchemaError';
    this.path = path;
  }
}

type Json = Record<string, unknown>;

const REGIONS = ['top', 'bottom', 'left', 'right', 'center'] as const;
const PRIORITIES = ['P0', 'P1', 'P2'] as const;
const SOURCE_KINDS = ['manual', 'prd', 'diff'] as const;
const KEY_CODES = ['back', 'home'] as const;
const ACTION_TYPES = [
  'tap',
  'longPress',
  'swipe',
  'input',
  'key',
  'launch',
  'wait',
  'tapText',
  'scroll',
] as const;
const SCROLL_DIRECTIONS = ['up', 'down'] as const;
const ASSERTION_KINDS = [
  'element-exists',
  'text-equals',
  'text-contains',
  'log-contains',
  'no-error-log',
  'visual',
] as const;

function fail(path: string, reason: string): never {
  throw new PointSchemaError(path, reason);
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, path: string): Json {
  if (!isRecord(value)) fail(path, '必须是对象');
  return value;
}

function asArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, '必须是数组');
  return value;
}

function asString(value: unknown, path: string): string {
  if (typeof value !== 'string') fail(path, '必须是字符串');
  if (value.trim() === '') fail(path, '不许为空字符串');
  return value;
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, '必须是有限数字');
  return value;
}

function asEnum<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  const text = asString(value, path);
  const hit = allowed.find((item) => item === text);
  if (hit === undefined) fail(path, '只能是 ' + allowed.join(' / ') + '，实际是 ' + text);
  return hit;
}

function parseScreenPoint(value: unknown, path: string): Point {
  const raw = asRecord(value, path);
  return { x: asNumber(raw.x, path + '.x'), y: asNumber(raw.y, path + '.y') };
}

/** 选择器至少要能定位：只给 region / index 等于没给。 */
function parseSelector(value: unknown, path: string): ElementSelector {
  const raw = asRecord(value, path);
  const selector: ElementSelector = {};
  if (raw.text !== undefined) selector.text = asString(raw.text, path + '.text');
  if (raw.type !== undefined) selector.type = asString(raw.type, path + '.type');
  if (raw.region !== undefined) selector.region = asEnum(raw.region, path + '.region', REGIONS);
  if (raw.index !== undefined) {
    const index = asNumber(raw.index, path + '.index');
    if (!Number.isInteger(index) || index < 0) fail(path + '.index', '必须是非负整数');
    selector.index = index;
  }
  if (selector.text === undefined && selector.type === undefined) {
    fail(path, '至少要有 text 或 type：只给 region / index 无法定位元素');
  }
  return selector;
}

/**
 * 校验并构造一个 PlannedAction。
 *
 * 导出给探索重放用（docs/05 §3.7）：decision-<step>.json 里的 chosen / candidates[].action
 * 与 points.json 里的 action 是同一个结构，两处各写一份校验器必然漂移。
 */
export function parseAction(value: unknown, path: string): PlannedAction {
  const raw = asRecord(value, path);
  const type = asEnum(raw.type, path + '.type', ACTION_TYPES);
  switch (type) {
    case 'tap':
      return { type, point: parseScreenPoint(raw.point, path + '.point') };
    case 'longPress':
      return {
        type,
        point: parseScreenPoint(raw.point, path + '.point'),
        durationMs: asNumber(raw.durationMs, path + '.durationMs'),
      };
    case 'swipe':
      return {
        type,
        from: parseScreenPoint(raw.from, path + '.from'),
        to: parseScreenPoint(raw.to, path + '.to'),
        durationMs: asNumber(raw.durationMs, path + '.durationMs'),
      };
    case 'input':
      return { type, text: asString(raw.text, path + '.text') };
    case 'key':
      return { type, code: asEnum(raw.code, path + '.code', KEY_CODES) };
    case 'launch':
      return {
        type,
        bundleId: asString(raw.bundleId, path + '.bundleId'),
        ability: raw.ability === undefined ? undefined : asString(raw.ability, path + '.ability'),
        uri: raw.uri === undefined ? undefined : asString(raw.uri, path + '.uri'),
      };
    case 'wait':
      return { type, ms: asNumber(raw.ms, path + '.ms') };
    case 'tapText':
      return { type, selector: parseSelector(raw.selector, path + '.selector') };
    case 'scroll': {
      const ratio = asNumber(raw.distanceRatio, path + '.distanceRatio');
      if (ratio <= 0 || ratio > 1) fail(path + '.distanceRatio', '必须在 (0, 1] 之间，实际是 ' + ratio);
      return { type, direction: asEnum(raw.direction, path + '.direction', SCROLL_DIRECTIONS), distanceRatio: ratio };
    }
  }
}

function parseAssertion(value: unknown, path: string): Assertion {
  const raw = asRecord(value, path);
  const kind = asEnum(raw.kind, path + '.kind', ASSERTION_KINDS);
  switch (kind) {
    case 'element-exists':
      return { kind, selector: parseSelector(raw.selector, path + '.selector') };
    case 'text-equals':
    case 'text-contains':
      return {
        kind,
        selector: parseSelector(raw.selector, path + '.selector'),
        expected: asString(raw.expected, path + '.expected'),
      };
    case 'log-contains':
      return {
        kind,
        pattern: asString(raw.pattern, path + '.pattern'),
        channel: raw.channel === undefined ? undefined : asString(raw.channel, path + '.channel'),
      };
    case 'no-error-log':
      return {
        kind,
        channels:
          raw.channels === undefined
            ? undefined
            : asArray(raw.channels, path + '.channels').map((item, index) =>
                asString(item, path + '.channels[' + index + ']'),
              ),
      };
    case 'visual':
      return {
        kind,
        prompt: asString(raw.prompt, path + '.prompt'),
        expected: asString(raw.expected, path + '.expected'),
      };
  }
}

function parseVerificationPoint(value: unknown, path: string): VerificationPoint {
  const raw = asRecord(value, path);
  const sourceRaw = asRecord(raw.source, path + '.source');
  const assertions = asArray(raw.assertions, path + '.assertions').map((item, index) =>
    parseAssertion(item, path + '.assertions[' + index + ']'),
  );
  if (assertions.length === 0) {
    fail(path + '.assertions', '至少一条断言：没有断言就无法判定通过与否');
  }
  const point: VerificationPoint = {
    id: asString(raw.id, path + '.id'),
    title: asString(raw.title, path + '.title'),
    source: {
      kind: asEnum(sourceRaw.kind, path + '.source.kind', SOURCE_KINDS),
      ref: asString(sourceRaw.ref, path + '.source.ref'),
    },
    precondition: asArray(raw.precondition, path + '.precondition').map((item, index) =>
      parseAction(item, path + '.precondition[' + index + ']'),
    ),
    action: asArray(raw.action, path + '.action').map((item, index) =>
      parseAction(item, path + '.action[' + index + ']'),
    ),
    assertions,
    priority: asEnum(raw.priority, path + '.priority', PRIORITIES),
  };
  // 数据态 id 只做「非空字符串」校验：id 在不在知识库里由 demo:run 查（schema 不该读磁盘）
  if (raw.dataState !== undefined) point.dataState = asString(raw.dataState, path + '.dataState');
  return point;
}

/**
 * 校验一坨未知数据是不是合法的定点列表。
 * 空数组直接判失败：0 条定点跑出来的「全绿」是假绿。
 */
export function parsePoints(raw: unknown): VerificationPoint[] {
  const list = asArray(raw, '定点列表');
  if (list.length === 0) fail('定点列表', '不许为空数组');
  const points = list.map((item, index) => parseVerificationPoint(item, '定点[' + index + ']'));
  const seen = new Set<string>();
  for (const point of points) {
    if (seen.has(point.id)) fail('定点列表', 'id 重复：' + point.id);
    seen.add(point.id);
  }
  return points;
}
