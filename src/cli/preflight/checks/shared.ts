import type { LayoutNode } from '../../../contracts/index.js';
import { matchSelector } from '../../../selector/index.js';

/** 命中第一条就够：同一类问题不重复报，报告里也好读。 */
export function firstHit(layout: LayoutNode, patterns: string[]): string | null {
  for (const pattern of patterns) {
    if (matchSelector(layout, { text: pattern }).length > 0) return pattern;
  }
  return null;
}
