/**
 * 布局树解析（结构来源：docs/10 §7.2 真机实测）。
 *
 * 真机事实：
 * - 每个节点的属性放在 attributes 子对象里，值一律是字符串（可能是空串）
 * - bounds 形如 "[0,0][1216,2688]"
 * - 不提供遮挡信息，所以这里不做「是否被遮挡」的判断
 */
import type { LayoutNode } from '../../../contracts/index.js';

const BOUNDS_PATTERN = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function parseBounds(text: string | undefined): LayoutNode['bounds'] | null {
  if (text === undefined) return null;
  const matched = BOUNDS_PATTERN.exec(text);
  if (matched === null) return null;
  return {
    left: Number(matched[1]),
    top: Number(matched[2]),
    right: Number(matched[3]),
    bottom: Number(matched[4]),
  };
}

/** 没有 bounds 的节点点不到，直接丢弃；子节点照常保留。 */
function parseNode(value: unknown): LayoutNode | null {
  const node = asRecord(value);
  if (node === null) return null;
  const attributes = asRecord(node.attributes) ?? {};
  const bounds = parseBounds(asString(attributes.bounds));
  if (bounds === null) return null;

  const children: LayoutNode[] = [];
  const rawChildren = Array.isArray(node.children) ? node.children : [];
  for (const child of rawChildren) {
    const parsed = parseNode(child);
    if (parsed !== null) children.push(parsed);
  }

  const text = asString(attributes.text) ?? asString(attributes.description);
  const type = asString(attributes.type);
  const result: LayoutNode = {
    bounds,
    clickable: asString(attributes.clickable) === 'true',
    children,
  };
  if (text !== undefined) result.text = text;
  if (type !== undefined) result.type = type;
  // focused 只对输入框有意义：其它节点也带 focused=false，写上去只会让「没焦点」和「不是输入框」分不开
  const focused = asString(attributes.focused);
  if (type === 'TextInput' && focused !== undefined) result.focused = focused === 'true';
  // 只有 checkable 节点才带 checked：普通节点也写 checked=false，会让「未勾选」和「不是勾选框」分不开
  if (asString(attributes.checkable) === 'true') result.checked = asString(attributes.checked) === 'true';
  return result;
}

export function parseLayout(raw: unknown): LayoutNode | null {
  return parseNode(raw);
}
