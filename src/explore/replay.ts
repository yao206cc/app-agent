/**
 * 重放决策来源（docs/07 准则 3）。
 *
 * 不调模型：按步号读回上次的决策。
 *
 * 校验方式见 isExecutable：**不比页面指纹，比目标还在不在**。
 * 原因（2026-11-10 真机实测）：首页推荐流 / 角标 / 倒计时每次冷启动都不同，
 * 两次冷启动的布局签名就不一样，硬比指纹等于「永远不能重放」。
 * 真正要防的是「照着旧决策去点一个已经不存在的东西」——那才会产生假证据。
 */
import type { ExploreDecision, LayoutNode, PlannedAction } from '../contracts/index.js';
import { matchSelector } from '../perception/index.js';
import type { DecideInput, DecideResult, Decider } from './types.js';

/**
 * 记录的动作在当前页面上还能不能执行。
 *
 * - key / scroll：与页面内容无关，永远可执行
 * - tapText：文案还在（与 runner 用同一份 matchSelector，避免「重放点不到、定点点得到」）
 * - tap：坐标还在屏幕内（页面变了但布局没大改时仍然有效）
 * - 其余类型：探索白名单里没有，出现即说明决策文件被改过
 */
function isExecutable(action: PlannedAction, layout: LayoutNode | null): boolean {
  if (layout === null) return false;
  switch (action.type) {
    case 'key':
    case 'scroll':
      return true;
    case 'tapText':
      return matchSelector(layout, action.selector).length > 0;
    case 'tap': {
      const screen = layout.bounds;
      return (
        action.point.x >= screen.left &&
        action.point.x <= screen.right &&
        action.point.y >= screen.top &&
        action.point.y <= screen.bottom
      );
    }
    default:
      return false;
  }
}

export function createReplayDecider(decisions: ExploreDecision[]): Decider {
  const byStep = new Map<number, ExploreDecision>();
  for (const decision of decisions) byStep.set(decision.stepIndex, decision);

  return {
    model: 'replay',
    async decide(input: DecideInput): Promise<DecideResult> {
      const decision = byStep.get(input.stepIndex);
      if (decision === undefined) {
        throw new Error(
          '重放缺决策文件：第 ' +
            input.stepIndex +
            ' 步没有 decision-<step>.json（docs/05 §3.7）',
        );
      }
      const result: DecideResult = {
        candidates: decision.candidates,
        reason: decision.reason,
        promptHash: decision.promptHash,
      };
      if (decision.pageSignature !== input.observation.signature) {
        if (!isExecutable(decision.chosen, input.observation.layout)) {
          throw new Error(
            '重放目标已消失：第 ' +
              input.stepIndex +
              ' 步记录的动作在当前页面找不到（记录页面 ' +
              decision.pageSignature +
              '，当前 ' +
              input.observation.signature +
              '）',
          );
        }
        result.pageMismatch = true;
      }
      return result;
    },
  };
}

