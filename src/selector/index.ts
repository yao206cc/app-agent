/**
 * 元素选择与定位（支撑模块，docs/04 §4.1）。
 *
 * 为什么单独成包：`perception` 和 `judge` 都要「按选择器在布局树里找元素」，
 * 但 `judge` 不许依赖 `perception`（那会间接依赖 device，破 docs/04 §4.2 承重墙 2）。
 * 所以把这套纯函数放在只依赖 contracts 的支撑模块里，两边共用同一份实现，
 * 避免「runner 点得到、judge 判不到」这种两份实现漂移。
 *
 * 本包零设备依赖、零业务词汇（购物车 / 商品 / 订单）。
 */
import type { ElementSelector, LayoutNode, Point } from '../contracts/index.js';

export type Region = NonNullable<ElementSelector['region']>;

/** 区域判定阈值：归一化偏离超过 60% 半宽/半高才算 left/right/top/bottom。 */
const REGION_RATIO = 0.6;

/** 一个可用的界面元素：布局树节点 + 算好的中心点与区域。 */
export interface UiElement {
  text?: string;
  type?: string;
  bounds: LayoutNode['bounds'];
  center: Point;
  clickable: boolean;
  region: Region;
}

export function flatten(root: LayoutNode): LayoutNode[] {
  const all: LayoutNode[] = [];
  const visit = (node: LayoutNode): void => {
    all.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return all;
}

export function centerOf(node: LayoutNode): Point {
  return {
    x: Math.round((node.bounds.left + node.bounds.right) / 2),
    y: Math.round((node.bounds.top + node.bounds.bottom) / 2),
  };
}

/**
 * 判定点落在屏幕的哪个区域。
 *
 * 必须**归一化后**再比大小：竖屏（1216x2688）下绝对像素差会把底部 tab 判成 right
 * （实测踩过：底部「我的」dx=487、dy=1214，按像素比会误判）。
 */
export function regionOf(point: Point, screen: LayoutNode['bounds']): Region {
  const halfWidth = (screen.right - screen.left) / 2;
  const halfHeight = (screen.bottom - screen.top) / 2;
  const dx = point.x - (screen.left + halfWidth);
  const dy = point.y - (screen.top + halfHeight);
  const ratioX = halfWidth > 0 ? Math.abs(dx) / halfWidth : 0;
  const ratioY = halfHeight > 0 ? Math.abs(dy) / halfHeight : 0;
  if (ratioX <= REGION_RATIO && ratioY <= REGION_RATIO) return 'center';
  if (ratioX >= ratioY) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'bottom' : 'top';
}

export function toElement(node: LayoutNode, screen: LayoutNode['bounds']): UiElement {
  const center = centerOf(node);
  const element: UiElement = {
    bounds: node.bounds,
    center,
    clickable: node.clickable,
    region: regionOf(center, screen),
  };
  if (node.text !== undefined) element.text = node.text;
  if (node.type !== undefined) element.type = node.type;
  return element;
}

/**
 * 列出页面上的元素。
 * 默认只保留「有文案或自身可点击」的节点：纯布局容器对测试没有意义。
 */
export function extractElements(
  root: LayoutNode,
  options: { clickableOnly?: boolean } = {},
): UiElement[] {
  const screen = root.bounds;
  return flatten(root)
    .filter((node) => (options.clickableOnly === true ? node.clickable : node.clickable || node.text !== undefined))
    .map((node) => toElement(node, screen));
}

/** 先精确匹配，再退化为包含匹配（docs/05 §2.4 的「精确或包含」）。 */
function matchText(nodes: LayoutNode[], text: string): LayoutNode[] {
  const exact = nodes.filter((node) => node.text === text);
  if (exact.length > 0) return exact;
  return nodes.filter((node) => node.text !== undefined && node.text.includes(text));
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
 * 按选择器匹配节点，保持文档顺序。
 *
 * 定位（runner 点击）与判定（judge 断言）共用这一份：两边各写一份必然漂移，
 * 出现「点得到但判不到」的假失败。
 */
export function matchSelector(root: LayoutNode, selector: ElementSelector): LayoutNode[] {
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
  return candidates;
}

/**
 * 按选择器找元素中心。找不到返回 null，由调用方决定是报错还是跳过。
 * 注意：返回的是「文案节点」的中心，点击命中依赖它落在可点击父节点范围内。
 */
export function findElementCenter(root: LayoutNode, selector: ElementSelector): Point | null {
  const hit = matchSelector(root, selector)[selector.index ?? 0];
  return hit === undefined ? null : centerOf(hit);
}

