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
  /**
   * 子文案标签：自身没有 text 时，取子节点文案拼成一句（只用于展示）。
   * 底部 tab 这类「容器可点、文案在子节点」的入口全靠它才能被模型认出来。
   */
  label?: string;
  type?: string;
  bounds: LayoutNode['bounds'];
  center: Point;
  clickable: boolean;
  region: Region;
}

/** 子文案最多取几段 / 多少字：只做展示标签，太长会把 prompt 撑爆。 */
const LABEL_MAX_PARTS = 3;
const LABEL_MAX_CHARS = 24;
/** 标签必须像人话：至少含一个字母 / 数字 / 汉字（过滤图标字形、零宽字符）。 */
const LABEL_VISIBLE = /[\p{L}\p{N}]/u;

function descendantLabel(node: LayoutNode): string | undefined {
  const parts: string[] = [];
  const visit = (current: LayoutNode): void => {
    for (const child of current.children) {
      if (parts.length >= LABEL_MAX_PARTS) return;
      const text = child.text?.trim();
      if (text !== undefined && text !== '' && LABEL_VISIBLE.test(text) && !parts.includes(text)) {
        parts.push(text);
        continue;
      }
      visit(child);
    }
  };
  visit(node);
  if (parts.length === 0) return undefined;
  const joined = parts.join(' / ');
  return joined.length > LABEL_MAX_CHARS ? joined.slice(0, LABEL_MAX_CHARS) : joined;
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
    .map((node) => {
      const element = toElement(node, screen);
      if (element.text === undefined) {
        const label = descendantLabel(node);
        if (label !== undefined) element.label = label;
      }
      return element;
    });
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

/* ------------------------------------------------------------------ *
 * 浮层识别与关闭（docs/05 §3.3.2）
 *
 * 为什么放在 selector：这是纯布局树判断，runner 要用、judge 以后也可能要用，
 * 放进 runner 会让「怎么找浮层」和「怎么执行」缠在一起。
 * 阈值全是技术默认值（与业务无关），业务相关的关闭文案走 .env 的 DISMISS_TEXTS。
 * ------------------------------------------------------------------ */

/** 底部弹层：面积够大、贴底、上边界在屏幕下半部分。 */
const OVERLAY_MIN_AREA_RATIO = 0.25;
const OVERLAY_BOTTOM_TOP_RATIO = 0.4;
const OVERLAY_BOTTOM_EDGE_RATIO = 0.95;
/** 居中 dialog：够宽、不占满屏、垂直居中、四边不贴边，且同层有全屏遮罩。 */
const DIALOG_MIN_WIDTH_RATIO = 0.5;
const DIALOG_MIN_AREA_RATIO = 0.1;
const DIALOG_MAX_AREA_RATIO = 0.5;
const DIALOG_CENTER_TOLERANCE_RATIO = 0.15;
const DIALOG_EDGE_MARGIN_RATIO = 0.1;
const MASK_AREA_RATIO = 0.95;
/** 关闭按钮：无文案、小尺寸、落在浮层右上角邻域。 */
const CLOSE_MAX_SIZE = 120;
const CLOSE_RIGHT_NEAR = 200;
const CLOSE_RIGHT_BACK = 60;
const CLOSE_TOP_NEAR = 220;
const CLOSE_TOP_BACK = 20;
/** 点浮层外兜底：从浮层上边界往上这么多像素。 */
const CLOSE_OUTSIDE_GAP = 60;
/** 报错与保护判定只取前几条文案，避免把整页文字塞进日志。 */
const OVERLAY_TEXT_LIMIT = 5;

export interface Overlay {
  node: LayoutNode;
  /** 浮层内部文案（前几条），用于「是不是被测对象」判定与报错 */
  texts: string[];
}

export interface DismissTarget {
  point: Point;
  /** 人话依据，写进证据 notes */
  reason: string;
}

export interface OverlayHit {
  overlay: Overlay;
  /** null = 识别到遮挡但找不到关闭方式（调用方必须报错，不许带着遮挡取证） */
  target: DismissTarget | null;
}

function areaOf(node: LayoutNode): number {
  const width = Math.max(0, node.bounds.right - node.bounds.left);
  const height = Math.max(0, node.bounds.bottom - node.bounds.top);
  return width * height;
}

function textOf(node: LayoutNode): string {
  return node.text?.trim() ?? '';
}

function textsOf(node: LayoutNode): string[] {
  const texts: string[] = [];
  for (const item of flatten(node)) {
    const text = textOf(item);
    if (text !== '' && texts.length < OVERLAY_TEXT_LIMIT) texts.push(text);
  }
  return texts;
}

function isMask(node: LayoutNode, screenArea: number): boolean {
  return textOf(node) === '' && areaOf(node) >= screenArea * MASK_AREA_RATIO;
}

function isBottomSheet(node: LayoutNode, screen: LayoutNode['bounds'], screenArea: number): boolean {
  const height = screen.bottom - screen.top;
  return (
    node.clickable &&
    textOf(node) === '' &&
    areaOf(node) >= screenArea * OVERLAY_MIN_AREA_RATIO &&
    node.bounds.bottom >= screen.top + height * OVERLAY_BOTTOM_EDGE_RATIO &&
    node.bounds.top >= screen.top + height * OVERLAY_BOTTOM_TOP_RATIO
  );
}

function isCenteredDialog(node: LayoutNode, screen: LayoutNode['bounds'], screenArea: number): boolean {
  const width = node.bounds.right - node.bounds.left;
  const screenWidth = screen.right - screen.left;
  const screenHeight = screen.bottom - screen.top;
  const area = areaOf(node);
  const centerY = (node.bounds.top + node.bounds.bottom) / 2;
  const screenCenterY = (screen.top + screen.bottom) / 2;
  return (
    width >= screenWidth * DIALOG_MIN_WIDTH_RATIO &&
    area >= screenArea * DIALOG_MIN_AREA_RATIO &&
    area <= screenArea * DIALOG_MAX_AREA_RATIO &&
    Math.abs(centerY - screenCenterY) <= screenHeight * DIALOG_CENTER_TOLERANCE_RATIO &&
    node.bounds.top >= screen.top + screenHeight * DIALOG_EDGE_MARGIN_RATIO &&
    node.bounds.bottom <= screen.bottom - screenHeight * DIALOG_EDGE_MARGIN_RATIO &&
    textsOf(node).length > 0
  );
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * 找关闭方式：文案 → 右上角无文案小按钮 → 点浮层外。
 * 找不到返回 null，由调用方决定报错。
 */
export function findDismissTarget(
  root: LayoutNode,
  overlay: Overlay,
  dismissTexts: string[],
): DismissTarget | null {
  const inside = flatten(overlay.node);
  for (const text of dismissTexts) {
    const exact = inside.find((node) => textOf(node) === text);
    if (exact !== undefined) return { point: centerOf(exact), reason: '关闭文案「' + text + '」' };
  }
  for (const text of dismissTexts) {
    const partial = inside.find((node) => textOf(node).includes(text));
    if (partial !== undefined) return { point: centerOf(partial), reason: '关闭文案「' + text + '」' };
  }

  const bounds = overlay.node.bounds;
  const corner: Point = { x: bounds.right, y: bounds.top };
  const closeButtons = flatten(root).filter((node) => {
    if (!node.clickable || textOf(node) !== '') return false;
    const width = node.bounds.right - node.bounds.left;
    const height = node.bounds.bottom - node.bounds.top;
    if (width > CLOSE_MAX_SIZE || height > CLOSE_MAX_SIZE) return false;
    return (
      node.bounds.right >= bounds.right - CLOSE_RIGHT_BACK &&
      node.bounds.right <= bounds.right + CLOSE_RIGHT_NEAR &&
      node.bounds.top >= bounds.top - CLOSE_TOP_BACK &&
      node.bounds.top <= bounds.top + CLOSE_TOP_NEAR
    );
  });
  if (closeButtons.length > 0) {
    const nearest = closeButtons.reduce((best, node) =>
      distance(centerOf(node), corner) < distance(centerOf(best), corner) ? node : best,
    );
    return { point: centerOf(nearest), reason: '浮层右上角关闭按钮' };
  }

  const outsideY = bounds.top - CLOSE_OUTSIDE_GAP;
  if (outsideY > root.bounds.top) {
    return {
      point: { x: Math.round((bounds.left + bounds.right) / 2), y: outsideY },
      reason: '点击浮层外区域',
    };
  }
  return null;
}

/**
 * 找当前页面上的遮挡层。
 *
 * 底部弹层是**高置信**规则（2026-11-09 真机实测命中），识别到就返回，哪怕找不到关闭方式；
 * 居中 dialog 是**低置信**规则，只有确实找到关闭方式才当浮层，避免把普通内容容器误判成弹窗。
 */
export function findBlockingOverlay(root: LayoutNode, dismissTexts: string[]): OverlayHit | null {
  const screen = root.bounds;
  const screenArea = areaOf(root);
  let best: OverlayHit | null = null;
  let bestArea = Number.POSITIVE_INFINITY;

  const visit = (parent: LayoutNode): void => {
    const hasMask = parent.children.some((child) => isMask(child, screenArea));
    for (const node of parent.children) {
      const area = areaOf(node);
      if (area < bestArea) {
        const overlay: Overlay = { node, texts: textsOf(node) };
        if (isBottomSheet(node, screen, screenArea)) {
          best = { overlay, target: findDismissTarget(root, overlay, dismissTexts) };
          bestArea = area;
        } else if (hasMask && isCenteredDialog(node, screen, screenArea)) {
          const target = findDismissTarget(root, overlay, dismissTexts);
          if (target !== null) {
            best = { overlay, target };
            bestArea = area;
          }
        }
      }
      visit(node);
    }
  };
  visit(root);

  return best;
}

