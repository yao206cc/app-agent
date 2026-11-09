/**
 * 执行引擎（最简版，docs/08 §三 阶段 1）。
 *
 * 唯一同时碰 device 和 store 的包（docs/04 §4.2 承重墙 1）。
 * 每步：执行动作（可选）→ 观测 → 落盘；任一步失败立即停并标记 failed。
 */
import type { Step } from '../contracts/index.js';
import type { DevicePort } from '../device/port.js';
import { executeAction } from '../actions/index.js';
import type { FileStore, RunRecord, StepArtifacts } from '../store/index.js';

/** 步骤契约在 contracts（docs/05 §2.6）；这里转出去，调用方不必知道它搬过家。 */
export type { Step } from '../contracts/index.js';

export interface RunContext {
  run: RunRecord;
  device: DevicePort;
  store: FileStore;
}

export interface StepResult {
  index: number;
  intent: string;
  ok: boolean;
  error?: string;
  artifacts?: StepArtifacts;
}

export interface RunResult {
  runId: string;
  status: 'completed' | 'failed';
  steps: StepResult[];
}

export interface RunOptions {
  onStep?: (result: StepResult) => void;
  /**
   * 分段执行时置 false：由调用方在所有分段跑完后统一收尾。
   * cli 需要在定点之间插导航，只能一段一段调 runSteps，不能每段都写 completed。
   */
  finishRun?: boolean;
}

export async function runSteps(
  steps: Step[],
  ctx: RunContext,
  options: RunOptions = {},
): Promise<RunResult> {
  const results: StepResult[] = [];

  for (const step of steps) {
    try {
      if (step.action !== undefined) {
        await executeAction(ctx.device, step.action);
      }
      const screenshot = await ctx.device.screenshot();
      const layout = await ctx.device.layout();
      const artifacts = await ctx.store.saveStep(ctx.run, {
        index: step.index,
        intent: step.intent,
        screenshot,
        layout,
      });
      const result: StepResult = { index: step.index, intent: step.intent, ok: true, artifacts };
      results.push(result);
      options.onStep?.(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result: StepResult = { index: step.index, intent: step.intent, ok: false, error: message };
      results.push(result);
      options.onStep?.(result);
      await ctx.store.finish(ctx.run, 'failed');
      return { runId: ctx.run.runId, status: 'failed', steps: results };
    }
  }

  if (options.finishRun ?? true) await ctx.store.finish(ctx.run, 'completed');
  return { runId: ctx.run.runId, status: 'completed', steps: results };
}
