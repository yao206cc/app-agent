/**
 * 页面指纹（docs/05 §2.2：判断「两次观测是不是同一个页面」）。
 *
 * 数字一律归一化：价格 / 倒计时 / 状态栏时间每次观测都在变，
 * 含数字的指纹永远不稳定。代价见 docs/09 §四（结构相同、只有数字不同的页面会撞指纹）。
 */
import { createHash } from 'node:crypto';
import type { LayoutNode } from '../contracts/index.js';

/** 把数字串换成 #，保留文案骨架与标点。 */
export function normalizeText(text: string): string {
  return text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
}

function lineOf(node: LayoutNode, depth: number): string {
  const bounds = node.bounds;
  const box = [bounds.left, bounds.top, bounds.right, bounds.bottom].join(',');
  const text = node.text === undefined ? '' : normalizeText(node.text);
  return depth + '|' + (node.type ?? '') + '|' + box + '|' + (node.clickable ? '1' : '0') + '|' + text;
}

/** 拿不到布局树时返回固定值，不伪造空树（docs/05 §2.2）。 */
export function signatureOf(layout: LayoutNode | null): string {
  if (layout === null) return 'no-layout';
  const lines: string[] = [];
  const visit = (node: LayoutNode, depth: number): void => {
    lines.push(lineOf(node, depth));
    for (const child of node.children) visit(child, depth + 1);
  };
  visit(layout, 0);
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);
}

