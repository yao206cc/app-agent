/**
 * 模型输出的确定性校验（docs/05 §3.7）。
 *
 * 模型可以胡说，代码不许跟着胡说：越界下标、白名单外的动作、命中禁止文案的入口
 * 一律丢弃；一个都不剩就报错，**绝不退化成随机点**（docs/07 准则 1 / 4）。
 */
import type { ElementSelector, ExploreCandidate, PlannedAction } from '../contracts/index.js';
import { extractJsonValue } from '../inference/index.js';
import type { UiElement } from '../perception/index.js';
import type { OffAppFilter } from './types.js';

/** 一次滚动的行程占屏高比例：与定点路径的 scroll 默认一致。 */
const SCROLL_RATIO = 0.5;
/** 候选上限：模型爱多写，多了只是噪声。 */
const MAX_CANDIDATES = 5;
/** 报错时带多少原文：够定位「模型到底回了什么」，又不至于把日志刷爆。 */
const RAW_PREVIEW = 200;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** 动作键：同一页面上「试过没有」按它判（docs/05 §3.7 重复守卫）。 */
export function actionKeyOf(action: PlannedAction): string {
  switch (action.type) {
    case 'tap':
      return 'tap:' + action.point.x + ',' + action.point.y;
    case 'longPress':
      return 'longPress:' + action.point.x + ',' + action.point.y;
    case 'swipe':
      return (
        'swipe:' + action.from.x + ',' + action.from.y + '->' + action.to.x + ',' + action.to.y
      );
    case 'input':
      return 'input:' + action.text;
    case 'key':
      return 'key:' + action.code;
    case 'launch':
      return 'launch:' + action.bundleId;
    case 'wait':
      return 'wait:' + action.ms;
    case 'tapText':
      return 'tapText:' + (action.selector.text ?? action.selector.type ?? '?');
    case 'scroll':
      return 'scroll:' + action.direction;
  }
}

/** 包含匹配：文案表是人工维护的短词，精确匹配会漏掉「去结算(2)」这类带后缀的按钮。 */
function matchesAny(text: string | undefined, texts: string[]): boolean {
  if (text === undefined) return false;
  return texts.some((item) => text.includes(item));
}

/**
 * 护栏匹配用：自身文案优先，没有就用子文案标签。
 * 容器可点、文案在子节点时（底部 tab / 「提交订单」按钮），只看自身文案会漏挡。
 */
function guardText(element: UiElement): string | undefined {
  return element.text ?? element.label;
}

/**
 * 出界期间允许「点一张图」的元素类型（ArkUI 组件名，属技术默认值，AGENTS §3.2）。
 * 只认图片类：无文案的列表行 / 容器不在其中，避免把「更多」菜单当成缩略图点开。
 */
const IMAGE_TYPES = ['Image', 'Photo', 'Thumbnail', 'GridItem'];

function isImageElement(element: UiElement): boolean {
  const type = element.type;
  if (type === undefined) return false;
  return IMAGE_TYPES.some((item) => type.includes(item));
}

function elementAction(element: UiElement): PlannedAction {
  if (element.text !== undefined) {
    const selector: ElementSelector = { text: element.text };
    if (element.type !== undefined) selector.type = element.type;
    return { type: 'tapText', selector };
  }
  // 无文案的图标按钮只能按坐标点：tapText 没有可匹配的文案
  return { type: 'tap', point: element.center };
}

function toKeyAction(value: string): PlannedAction | null {
  if (value === 'back') return { type: 'key', code: 'back' };
  if (value === 'home') return { type: 'key', code: 'home' };
  // 模型偶尔把滚动写成 key=scrollDown / scroll_up：方向能认出来就归一化，不猜别的
  const scroll = /^scroll[_-]?(up|down)$/i.exec(value);
  if (scroll !== null) return toScrollAction(scroll[1].toLowerCase());
  return null;
}

function toScrollAction(value: string): PlannedAction | null {
  if (value === 'up') return { type: 'scroll', direction: 'up', distanceRatio: SCROLL_RATIO };
  if (value === 'down') return { type: 'scroll', direction: 'down', distanceRatio: SCROLL_RATIO };
  return null;
}

export interface ParseOptions {
  /** 当前页面的可点击元素清单：elementIndex 就是它的下标 */
  elements: UiElement[];
  /** EXPLORE_BLOCK_TEXTS：命中即丢弃（支付 / 下单 / 删除 / 退出登录等） */
  blockTexts: string[];
  /** EXPLORE_EXIT_TEXTS：命中即丢弃（相机 / 拍照 / 浏览器等进去就收不回来的入口） */
  exitTexts: string[];
  /** 受控出界：只放行「选图 / 确认 / 返回」，见 offAppAction（docs/05 §3.7） */
  offApp?: OffAppFilter;
}

/** 出界期间的唯一放行规则：allow 命中才留，deny 优先拒绝，点图受预算限制。 */
function offAppAction(element: UiElement, filter: OffAppFilter): PlannedAction | null {
  // deny 优先，且按「自身文案或子文案」判：容器可点、文案在子节点时也不能放过「属性 / 详情」
  if (matchesAny(guardText(element), filter.denyTexts)) return null;
  if (element.text !== undefined) {
    if (!matchesAny(element.text, filter.allowTexts)) return null;
    return elementAction(element);
  }
  if (!filter.allowImageTap) return null;
  if (!isImageElement(element)) return null;
  return { type: 'tap', point: element.center };
}

function toAction(record: Record<string, unknown>, options: ParseOptions): PlannedAction | null {
  const elementIndex = record.elementIndex;
  if (typeof elementIndex === 'number') {
    const inRange = Number.isInteger(elementIndex) && elementIndex >= 0 && elementIndex < options.elements.length;
    if (inRange) {
      const element = options.elements[elementIndex];
      if (!element.clickable) return null;
      if (matchesAny(guardText(element), options.blockTexts)) return null;
      // 出界入口在「执行前」就挡住：相机 / 浏览器一旦打开，副作用已经发生（docs/05 §3.7）
      if (matchesAny(guardText(element), options.exitTexts)) return null;
      if (options.offApp !== undefined) return offAppAction(element, options.offApp);
      return elementAction(element);
    }
    // 越界 / 负数 / 非整数下标是模型表示「没有元素」的哨兵（常见 {"elementIndex":-1,"scroll":"down"}）：
    // 不能因为下标非法就把同一对象里的合法 scroll / key 一起丢掉。
  }
  // scroll 先判：模型常把它写成 {"key":"scroll","scroll":"down"}，key 只是动作名；
  // 方向字段也见过 direction / value 两种写法，能认出 up/down 就归一化
  const scroll = record.scroll ?? record.direction ?? record.value;
  if (typeof scroll === 'string') {
    // 出界期间不许滚动浏览：翻相册就是「无节制处理内容」的入口
    if (options.offApp !== undefined) return null;
    return toScrollAction(scroll);
  }
  const key = record.key;
  if (typeof key === 'string') {
    const action = toKeyAction(key);
    if (action === null) return null;
    // 出界期间只允许返回：home 会把被测 App 一起切到后台
    if (options.offApp !== undefined && !(action.type === 'key' && action.code === 'back')) return null;
    return action;
  }
  return null;
}

function toCandidate(item: unknown, options: ParseOptions): ExploreCandidate | null {
  const record = asRecord(item);
  if (record === null) return null;
  const score = record.score;
  if (typeof score !== 'number' || Number.isNaN(score)) return null;
  const action = toAction(record, options);
  if (action === null) return null;
  const candidate: ExploreCandidate = { action, score: Math.min(1, Math.max(0, score)) };
  const reason = record.reason;
  if (typeof reason === 'string' && reason !== '') candidate.reason = reason;
  return candidate;
}

/**
 * 没有合规候选：App 内 → 整轮 blocked（不随机点）；
 * 出界子流程 → 调用方立刻回退，不整轮失败（docs/05 §3.7 校验第 5 条）。
 */
export class NoCandidateError extends Error {
  /** 候选是否全部被安全护栏（禁止文案 / 出界文案）挡住：目标模式据此判 blocked 而不是 not-found */
  readonly guardBlocked: boolean;
  /** 模型是不是「想滚动但没写方向」：目标模式据此重问一次，而不是直接按返回 */
  readonly scrollIntent: boolean;
  /** 被护栏挡住的动作键（tapText:去结算）：目标模式据此记 dead-ends（kind=guard-blocked） */
  readonly blockedKeys: string[];

  constructor(message: string, guardBlocked = false, scrollIntent = false, blockedKeys: string[] = []) {
    super(message);
    this.name = 'NoCandidateError';
    this.guardBlocked = guardBlocked;
    this.scrollIntent = scrollIntent;
    this.blockedKeys = blockedKeys;
  }
}

/** 模型表达「想滚动」的几种写法：key=scroll / reason 里写滚动 / 只给 elementIndex:-1。 */
const SCROLL_WORDS = /滚动|下滑|上滑|scroll|swipe\s*(up|down)/i;

/** 文本里有没有滚动语义：给目标决策判断「模型是不是想滚动但没写动作」。 */
export function hasScrollWords(text: string): boolean {
  return SCROLL_WORDS.test(text);
}

export function isScrollIntentCandidate(item: unknown, options: ParseOptions): boolean {
  const record = asRecord(item);
  if (record === null) return false;
  if (typeof record.key === 'string' && /^scroll/i.test(record.key)) return true;
  if (typeof record.scroll === 'string' && record.scroll !== '') return true;
  const index = record.elementIndex;
  const invalidIndex =
    typeof index === 'number' &&
    (!Number.isInteger(index) || index < 0 || index >= options.elements.length);
  if (invalidIndex && typeof record.reason === 'string' && SCROLL_WORDS.test(record.reason)) return true;
  return false;
}

/**
 * 这个候选是不是「元素存在、但被护栏挡住」：
 * 用于区分「页面上没有入口」（not-found）和「入口不允许走」（blocked）。
 */
export function isGuardBlockedCandidate(item: unknown, options: ParseOptions): boolean {
  const record = asRecord(item);
  if (record === null) return false;
  const index = record.elementIndex;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= options.elements.length) {
    return false;
  }
  const text = guardText(options.elements[index]);
  return matchesAny(text, options.blockTexts) || matchesAny(text, options.exitTexts);
}

/**
 * 被护栏挡住的动作键：只收「元素存在、但命中禁止文案 / 出界文案」的候选。
 * 目标模式用它记 dead-ends（kind=guard-blocked）——语义是「到不了」，不参与候选过滤。
 */
export function guardBlockedKeys(items: unknown[], options: ParseOptions): string[] {
  const keys: string[] = [];
  for (const item of items) {
    if (!isGuardBlockedCandidate(item, options)) continue;
    const record = asRecord(item);
    if (record === null) continue;
    const index = record.elementIndex;
    if (typeof index !== 'number' || !Number.isInteger(index)) continue;
    const element = options.elements[index];
    if (element === undefined) continue;
    const key = actionKeyOf(elementAction(element));
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

export interface ParsedDecision {
  candidates: ExploreCandidate[];
  reason: string;
}

/**
 * 校验候选数组。返回的候选一定都在白名单内、且按分数降序；可能为空。
 *
 * 导出给目标驱动探索用（docs/05 §3.12）：目标模式允许「已达成 + 0 候选」，
 * 不能像好奇心模式那样把空候选直接当错误。
 */
export function parseCandidates(
  rawCandidates: unknown,
  options: ParseOptions,
  raw: string,
  dropped?: string[],
): ExploreCandidate[] {
  if (!Array.isArray(rawCandidates)) {
    throw new Error('模型输出缺 candidates 数组：' + raw.slice(0, RAW_PREVIEW));
  }
  const byKey = new Map<string, ExploreCandidate>();
  for (const item of rawCandidates) {
    const candidate = toCandidate(item, options);
    if (candidate === null) {
      dropped?.push(describeDropped(item, options));
      continue;
    }
    const key = actionKeyOf(candidate.action);
    const existing = byKey.get(key);
    if (existing === undefined || candidate.score > existing.score) byKey.set(key, candidate);
  }
  return [...byKey.values()]
    .sort((left, right) => right.score - left.score)
    .slice(0, MAX_CANDIDATES);
}

/** 被丢弃的候选长什么样：只写「哪个元素 / 哪个键」，不猜原因（原因在护栏配置里）。 */
function describeDropped(item: unknown, options: ParseOptions): string {
  const record = asRecord(item);
  if (record === null) return '非法候选';
  const index = record.elementIndex;
  if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < options.elements.length) {
    const element = options.elements[index];
    return 'elementIndex ' + index + '（' + (element.text ?? element.label ?? '无文案') + '）';
  }
  if (typeof record.key === 'string') return 'key=' + record.key;
  if (typeof record.scroll === 'string') return 'scroll=' + record.scroll;
  return '非法候选';
}

/** 解析 + 校验模型输出。返回的候选一定都在白名单内、且按分数降序。 */
export function parseDecision(raw: string, options: ParseOptions): ParsedDecision {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonValue(raw));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      '模型输出不是合法 JSON：' + reason + '（原文前 ' + RAW_PREVIEW + ' 字符：' + raw.slice(0, RAW_PREVIEW) + '）',
    );
  }
  const record = asRecord(parsed);
  if (record === null) {
    throw new Error('模型输出不是 JSON 对象：' + raw.slice(0, RAW_PREVIEW));
  }
  const candidates = parseCandidates(record.candidates, options, raw);
  if (candidates.length === 0) {
    throw new NoCandidateError(
      '模型没给出任何合法候选（白名单：elementIndex / key / scroll；越界、命中禁止文案 / 出界文案、非可点击元素都会被丢弃）',
    );
  }
  const reason = typeof record.reason === 'string' ? record.reason : '';
  return { candidates, reason };
}
