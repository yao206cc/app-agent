/**
 * 执行引擎（最简版，docs/08 §三 阶段 1）。
 *
 * 唯一同时碰 device 和 store 的包（docs/04 §4.2 承重墙 1）。
 * 每步：执行动作（可选）→ 观测 → 落盘；任一步失败立即停并标记 failed。
 */
import type { Action } from '../contracts/index.js';
import type { DevicePort } from '../device/port.js';
import { executeAction } from '../actions/index.js';
import type { FileStore, RunRecord, StepArtifacts } from '../store/index.js';

export interface Step {
  index: number;
  intent: string;
  /** 省略表示「只观测不操作」，用于纯截图步骤 */
  action?: Action;
}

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

export interface RunHooks {
  onStep?: (result: StepResult) => void;
}

export async function runSteps(
  steps: Step[],
  ctx: RunContext,
  hooks: RunHooks = {},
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
      hooks.onStep?.(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result: StepResult = { index: step.index, intent: step.intent, ok: false, error: message };
      results.push(result);
      hooks.onStep?.(result);
      await ctx.store.finish(ctx.run, 'failed');
      return { runId: ctx.run.runId, status: 'failed', steps: results };
    }
  }

  await ctx.store.finish(ctx.run, 'completed');
  return { runId: ctx.run.runId, status: 'completed', steps: results };
}
