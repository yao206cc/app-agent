/**
 * 模型决策来源（docs/05 §3.7）。
 *
 * 只做三件事：把页面摊成元素清单 → 调一次模型 → 交给 parseDecision 校验。
 * 不碰设备、不写文件：模型不产副作用（docs/07 准则 1）。
 */
import type { InferenceClient } from '../inference/index.js';
import { extractElements } from '../perception/index.js';
import { parseDecision } from './parse.js';
import { buildDecisionPrompt } from './prompt.js';
import type { DecideInput, DecideResult, Decider } from './types.js';

export interface ModelDeciderOptions {
  inference: InferenceClient;
  /** 模型名，只用于日志与决策日志 */
  model: string;
  /** EXPLORE_BLOCK_TEXTS：命中即丢弃 */
  blockTexts: string[];
  /** EXPLORE_EXIT_TEXTS：命中即丢弃（会跳出被测 App 的入口） */
  exitTexts: string[];
  timeoutMs: number;
}

export function createModelDecider(options: ModelDeciderOptions): Decider {
  return {
    model: options.model,
    async decide(input: DecideInput): Promise<DecideResult> {
      const layout = input.observation.layout;
      if (layout === null) {
        throw new Error('拿不到布局树：探索决策没有输入（设备可能掉线，或页面没渲染出来）');
      }
      const elements = extractElements(layout, { clickableOnly: true });
      if (elements.length === 0) {
        throw new Error('当前页面没有可点击元素：探索无从下手（页面可能没渲染出来）');
      }
      const prompt = buildDecisionPrompt(input, elements);
      const completion = await options.inference.completeWithUsage(prompt.messages, {
        temperature: 0,
        timeoutMs: options.timeoutMs,
      });
      const parsed = parseDecision(completion.text, {
        elements,
        blockTexts: options.blockTexts,
        exitTexts: options.exitTexts,
        // 出界期间多一层 allow / deny 白名单：模型仍出候选，放不放行由这里说了算
        ...(input.offApp === undefined ? {} : { offApp: input.offApp }),
      });
      const result: DecideResult = {
        candidates: parsed.candidates,
        reason: parsed.reason,
        promptHash: prompt.hash,
      };
      if (completion.usage !== undefined) result.tokens = completion.usage.totalTokens;
      return result;
    },
  };
}
