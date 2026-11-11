/**
 * 判定（docs/08 §三 阶段 4）。
 *
 * 只读证据：不认识设备、不碰 store 的写入（docs/04 §4.2 承重墙 2）。
 * 阶段 4 只做确定性断言；`log-*` 与 `visual` 没有证据来源，一律判 uncertain，不猜。
 */
import type { Assertion, LayoutNode, Verdict, VerdictStatus, VerificationPoint } from '../contracts/index.js';
import { extractJsonValue, type ChatMessage, type InferenceClient } from '../inference/index.js';
import { flatten, matchSelector } from '../selector/index.js';

/** 一次观测（judge 的输入）：只取定点那一步的 observe 证据。 */
export interface Observation {
  stepIndex: number;
  screenshotPath: string;
  layoutPath: string | null;
  layout: LayoutNode | null;
  /** 截图字节：只有 visual 断言要用；不给则 visual 判 uncertain（不猜） */
  screenshot?: Buffer;
  /** 取证期间页面仍在变化：证据不自洽，整条定点判 blocked（docs/05 §3.3.2） */
  unstable?: boolean;
}

export interface JudgeInput {
  runId: string;
  point: VerificationPoint;
  observation: Observation;
  /** 页面错误特征（.env 的 PAGE_ERROR_PATTERNS）；命中即整条定点 blocked */
  errorPatterns: string[];
}

export interface Judge {
  judge(input: JudgeInput): Promise<Verdict[]>;
}

/** 视觉判卷端口（docs/05 §3.3）：只回答「这张截图里能不能看到」。 */
export interface VisionJudge {
  verify(input: { screenshot: Buffer; prompt: string; expected: string }): Promise<{
    pass: boolean;
    reason: string;
    confidence: number;
  }>;
}

export interface VisionJudgeOptions {
  /**
   * 视觉调用失败时通知调用方（cli 记 trace 的 vision.fallback）。
   * 失败仍然抛错，由 judgePoint 降级成 uncertain——不许当 pass。
   */
  onError?: (reason: string) => void;
}

/**
 * 视觉结论的置信度：模型判的是「看得见 / 看不见」，不是像素测量，所以不给 1。
 * 确定性断言恒为 1，两者在报告里能一眼区分（docs/09 R12）。
 */
const VISION_CONFIDENCE = 0.7;
/**
 * 视觉调用上限。deepseek-flash 是推理模型：实测 max_tokens=400 时 token 全被 reasoning 吃掉、
 * content 返回空串，所以必须留足（默认 4096 的推理预算对单条断言够用）。
 */
const VISION_MAX_TOKENS = 2048;
/** 单条视觉断言超时：实测 2~8s，60s 是兜底，避免一条断言拖死整轮。 */
const VISION_TIMEOUT_MS = 60000;

const VISION_SYSTEM_PROMPT = [
  '你是 UI 视觉判定器。用户给一张手机截图和一条判断条件，你只输出一个 JSON 对象，不要解释、不要 Markdown 围栏。',
  '',
  '输出格式固定：{"pass": true 或 false, "reason": "一句话依据"}',
  '',
  '规则：',
  '1. 只依据截图里真实可见的内容判断，不要推测被遮挡、屏幕外、或需要滚动才能看到的内容。',
  '2. 看不见、看不清、被弹层遮挡时 pass=false，并在 reason 里说明「看不见」。',
  '3. reason 必须引用你在图上看到的文案或位置，不要写「看起来没问题」这类空话。',
  '4. 不判断颜色值、像素间距、对齐偏差这类需要测量的东西：看不清就给 pass=false。',
].join('\n');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 造一个视觉判卷器。模型输出一律当脏数据：剥围栏 → JSON.parse → 逐字段校验。
 * 任何一步失败都抛错，由 judgePoint 降级成 uncertain，**不许当 pass**。
 */
export function createVisionJudge(
  client: InferenceClient,
  options: VisionJudgeOptions = {},
): VisionJudge {
  return {
    async verify(input) {
      try {
        const messages: ChatMessage[] = [
          { role: 'system', content: VISION_SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              { type: 'text', text: '判断条件：' + input.prompt + '\n期望：' + input.expected },
              { type: 'image', mimeType: 'image/png', data: input.screenshot },
            ],
          },
        ];
        const answer = await client.complete(messages, {
          maxTokens: VISION_MAX_TOKENS,
          timeoutMs: VISION_TIMEOUT_MS,
        });
        const json = extractJsonValue(answer);
        let raw: unknown;
        try {
          raw = JSON.parse(json);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error('视觉模型返回的不是合法 JSON（' + reason + '）：' + json.slice(0, 200));
        }
        if (!isRecord(raw) || typeof raw.pass !== 'boolean') {
          throw new Error('视觉模型返回缺少布尔字段 pass：' + json.slice(0, 200));
        }
        if (typeof raw.reason !== 'string' || raw.reason.trim() === '') {
          throw new Error('视觉模型返回缺少 reason：' + json.slice(0, 200));
        }
        return { pass: raw.pass, reason: raw.reason.trim(), confidence: VISION_CONFIDENCE };
      } catch (error) {
        options.onError?.(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
  };
}

/** 断言没有 id，用「定点 id + 下标」拼一个，报告里能直接指回第几条断言。 */
export function assertionIdOf(pointId: string, index: number): string {
  return pointId + '#' + index;
}

function evidenceOf(observation: Observation): string[] {
  return observation.layoutPath === null
    ? [observation.screenshotPath]
    : [observation.screenshotPath, observation.layoutPath];
}

function pageTexts(layout: LayoutNode): string[] {
  const texts: string[] = [];
  for (const node of flatten(layout)) {
    if (node.text !== undefined && node.text.trim() !== '') texts.push(node.text);
  }
  return texts;
}

/** 命中错误页特征就返回命中的那条文案；没命中返回 null。目标循环用它决定是否自恢复。 */
export function pageErrorHit(layout: LayoutNode | null, errorPatterns: string[]): string | null {
  if (layout === null) return null;
  const texts = pageTexts(layout);
  return errorPatterns.find((pattern) => texts.some((text) => text.includes(pattern))) ?? null;
}

/**
 * 页面到底渲染出来没有。
 *
 * 为什么必须单独判：网络断了的时候断言一定找不到元素，直接判 fail 会把
 * 「环境问题」说成「功能坏了」（2026-11-09 实测踩过，见 docs/09 §四）。
 */
function brokenPageReason(observation: Observation, errorPatterns: string[]): string | null {
  if (observation.layout === null) return '拿不到布局树：没有任何可判的证据（不伪造结论）';
  if (observation.unstable === true) {
    return '取证期间页面仍在变化（布局树签名不一致）：证据不自洽，不判 pass/fail';
  }
  const hit = pageErrorHit(observation.layout, errorPatterns);
  if (hit !== null) return '页面疑似未渲染：命中错误页特征「' + hit + '」';
  return null;
}

interface AssertionResult {
  status: VerdictStatus;
  reason: string;
  confidence: number;
}

/** 确定性断言恒为 1；视觉断言用模型给的置信度；判不了恒为 0。 */
function deterministic(status: 'pass' | 'fail', reason: string): AssertionResult {
  return { status, reason, confidence: 1 };
}

function uncertain(reason: string): AssertionResult {
  return { status: 'uncertain', reason, confidence: 0 };
}

async function judgeAssertion(
  assertion: Assertion,
  layout: LayoutNode,
  observation: Observation,
  vision: VisionJudge | undefined,
): Promise<AssertionResult> {
  switch (assertion.kind) {
    case 'element-exists': {
      const hits = matchSelector(layout, assertion.selector);
      const label = assertion.selector.text ?? assertion.selector.type ?? '?';
      return hits.length > 0
        ? deterministic('pass', '找到 ' + hits.length + ' 个匹配「' + label + '」的元素')
        : deterministic('fail', '页面上没有匹配「' + label + '」的元素');
    }
    case 'text-equals':
    case 'text-contains': {
      const label = assertion.selector.text ?? assertion.selector.type ?? '?';
      const node = matchSelector(layout, assertion.selector)[assertion.selector.index ?? 0];
      if (node === undefined) return deterministic('fail', '页面上没有匹配「' + label + '」的元素');
      const actual = node.text ?? '';
      const ok = assertion.kind === 'text-equals' ? actual === assertion.expected : actual.includes(assertion.expected);
      const how = assertion.kind === 'text-equals' ? '等于' : '包含';
      return ok
        ? deterministic('pass', '「' + actual + '」' + how + '「' + assertion.expected + '」')
        : deterministic('fail', '实际「' + actual + '」不' + how + '「' + assertion.expected + '」');
    }
    case 'log-contains':
    case 'no-error-log':
      return uncertain('日志通道未接入：只判确定性断言，不猜日志');
    case 'visual': {
      if (vision === undefined) {
        return uncertain('视觉判卷未注入：需要配置 VISION_MODEL_* 并走 demo:judge');
      }
      const screenshot = observation.screenshot;
      if (screenshot === undefined) return uncertain('没有截图字节：无法做视觉断言');
      try {
        const result = await vision.verify({
          screenshot,
          prompt: assertion.prompt,
          expected: assertion.expected,
        });
        return {
          status: result.pass ? 'pass' : 'fail',
          reason: '视觉判定：' + result.reason,
          confidence: result.confidence,
        };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return uncertain('视觉判卷失败：' + reason);
      }
    }
  }
}

/** 一条定点的全部断言结论。页面不可用时整条 blocked，不再逐条判。 */
export async function judgePoint(input: JudgeInput, vision?: VisionJudge): Promise<Verdict[]> {
  const evidence = evidenceOf(input.observation);
  const broken = brokenPageReason(input.observation, input.errorPatterns);
  const verdicts: Verdict[] = [];

  for (const [index, assertion] of input.point.assertions.entries()) {
    const base = {
      pointId: input.point.id,
      assertionId: assertionIdOf(input.point.id, index),
      runId: input.runId,
      evidence,
    };
    if (broken !== null) {
      verdicts.push({ ...base, status: 'blocked', confidence: 0, reason: broken });
      continue;
    }
    const layout = input.observation.layout;
    if (layout === null) {
      verdicts.push({ ...base, status: 'blocked', confidence: 0, reason: '拿不到布局树' });
      continue;
    }
    const result = await judgeAssertion(assertion, layout, input.observation, vision);
    verdicts.push({ ...base, status: result.status, confidence: result.confidence, reason: result.reason });
  }

  return verdicts;
}

export function createJudge(vision?: VisionJudge): Judge {
  return { judge: (input) => judgePoint(input, vision) };
}
