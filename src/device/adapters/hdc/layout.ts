/**
 * 布局树解析（结构来源：docs/10 §7.2 真机实测）。
 *
 * 真机事实：
 * - 每个节点的属性放在 attributes 子对象里，值一律是字符串（可能是空串）
 * - bounds 形如 "[0,0][1216,2688]"
 * - 不提供遮挡信息，所以这里不做「是否被遮挡」的判断
 */
import type { ElementSelector, LayoutNode, Point } from '../../../contracts/index.js';

const BOUNDS_PATTERN = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;

/** 区域判定阈值：偏离中心超过 60% 半宽/半高才算 left/right/top/bottom。 */
const REGION_RATIO = 0.6;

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
  return result;
}

export function parseLayout(raw: unknown): LayoutNode | null {
  return parseNode(raw);
}

function flatten(root: LayoutNode): LayoutNode[] {
  const all: LayoutNode[] = [];
  const visit = (node: LayoutNode): void => {
    all.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return all;
}

/** 先精确匹配，再退化为包含匹配（docs/05 §2.4 的「精确或包含」）。 */
function matchText(nodes: LayoutNode[], text: string): LayoutNode[] {
  const exact = nodes.filter((node) => node.text === text);
  if (exact.length > 0) return exact;
  return nodes.filter((node) => node.text !== undefined && node.text.includes(text));
}

function regionOf(point: Point, screen: LayoutNode['bounds']): NonNullable<ElementSelector['region']> {
  const halfWidth = (screen.right - screen.left) / 2;
  const halfHeight = (screen.bottom - screen.top) / 2;
  const dx = point.x - (screen.left + halfWidth);
  const dy = point.y - (screen.top + halfHeight);
  // 归一化后再比大小：屏幕是竖屏（1216x2688），绝对像素差会让底部 tab 被误判成 right。
  const ratioX = halfWidth > 0 ? Math.abs(dx) / halfWidth : 0;
  const ratioY = halfHeight > 0 ? Math.abs(dy) / halfHeight : 0;
  if (ratioX <= REGION_RATIO && ratioY <= REGION_RATIO) return 'center';
  if (ratioX >= ratioY) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'bottom' : 'top';
}

export function centerOf(node: LayoutNode): Point {
  return {
    x: Math.round((node.bounds.left + node.bounds.right) / 2),
    y: Math.round((node.bounds.top + node.bounds.bottom) / 2),
  };
}

export function findByText(
  root: LayoutNode,
  text: string,
  mode: 'exact' | 'contains' = 'contains',
): LayoutNode[] {
  const all = flatten(root);
  if (mode === 'exact') return all.filter((node) => node.text === text);
  return all.filter((node) => node.text !== undefined && node.text.includes(text));
}

/**
 * 按选择器找元素中心。找不到返回 null，由调用方决定是报错还是跳过。
 * 注意：返回的是「文案节点」的中心，点击命中依赖它落在可点击父节点范围内。
 */
export function findElementCenter(root: LayoutNode, selector: ElementSelector): Point | null {
  const screen = root.bounds;
  let candidates = flatten(root);
  if (selector.type !== undefined) {
    candidates = candidates.filter((node) => node.type === selector.type);
  }
  if (selector.text !== undefined) {
    candidates = matchText(candidates, selector.text);
  }
  if (selector.region !== undefined) {
    const region = selector.region;
    candidates = candidates.filter((node) => regionOf(centerOf(node), screen) === region);
  }
  const index = selector.index ?? 0;
  const hit = candidates[index];
  return hit === undefined ? null : centerOf(hit);
}
