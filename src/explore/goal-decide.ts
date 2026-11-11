/**
 * 目标驱动决策来源（docs/05 §3.12）。
 *
 * 只做三件事：把页面摊成元素清单 → 调一次模型 → 交给 parseGoalDecision 校验。
 * 不碰设备、不写文件：模型不产副作用（docs/07 准则 1）。
 */
import type { InferenceClient } from '../inference/index.js';
import { extractElements } from '../perception/index.js';
import { parseGoalDecision } from './goal-parse.js';
import { buildGoalPrompt } from './goal-prompt.js';
import type { GoalDecideInput, GoalDecideResult, GoalDecider } from './types.js';

export interface GoalDeciderOptions {
  inference: InferenceClient;
  /** 模型名，只用于日志与决策日志 */
  model: string;
  /** EXPLORE_BLOCK_TEXTS：命中即丢弃 */
  blockTexts: string[];
  /** EXPLORE_EXIT_TEXTS：命中即丢弃（会跳出被测 App 的入口） */
  exitTexts: string[];
  timeoutMs: number;
}

export function createGoalDecider(options: GoalDeciderOptions): GoalDecider {
  return {
    model: options.model,
    async decide(input: GoalDecideInput): Promise<GoalDecideResult> {
      const layout = input.observation.layout;
      if (layout === null) {
        throw new Error('拿不到布局树：目标决策没有输入（设备可能掉线，或页面没渲染出来）');
      }
      const elements = extractElements(layout, { clickableOnly: true });
      if (elements.length === 0) {
        throw new Error('当前页面没有可点击元素：目标决策无从下手（页面可能没渲染出来）');
      }
      const prompt = buildGoalPrompt(input, elements);
      const completion = await options.inference.completeWithUsage(prompt.messages, {
        temperature: 0,
        timeoutMs: options.timeoutMs,
      });
      const parsed = parseGoalDecision(completion.text, {
        elements,
        // 目标自带的 forbidden 与全局护栏合并：目标级禁点优先于模型候选
        blockTexts: [...options.blockTexts, ...(input.goal.forbidden ?? [])],
        exitTexts: options.exitTexts,
      });
      const result: GoalDecideResult = {
        candidates: parsed.candidates,
        reason: parsed.reason,
        promptHash: prompt.hash,
        assessment: parsed.assessment,
        goalReached: parsed.goalReached,
      };
      if (completion.usage !== undefined) result.tokens = completion.usage.totalTokens;
      return result;
    },
  };
}

