/**
 * PRD → 定点（docs/08 §三 阶段 3）。
 *
 * 输入是**已经取到的 Markdown 字符串**：拉取与鉴权在 cli 侧（docs/09 Q10），
 * 本文件不碰网络、不持有登录态（docs/04 §6.3 intake 边界）。
 * 模型输出一律当脏数据：过 parsePoints 校验，source.ref 由我们统一写死。
 */
import type { VerificationPoint } from '../contracts/index.js';
import type { ChatMessage, InferenceClient } from '../inference/index.js';
import { parsePoints } from './schema.js';

export interface ParsePrdOptions {
  client: InferenceClient;
  /** 来源标识（PRD 链接或文件路径），会写进每条定点的 source.ref */
  ref: string;
  /** 正文上限，超了直接报错而不是截断（截断会静默丢需求） */
  maxChars?: number;
}

const DEFAULT_MAX_CHARS = 20000;
const ERROR_SNIPPET = 200;

const SYSTEM_PROMPT = [
  '你是测试定点生成器。用户会给一份 PRD 正文，你只输出一个 JSON 数组，不要解释、不要 Markdown 围栏。',
  '',
  '每条定点字段固定：',
  '- id：短横线小写英文，如 cart-self-label',
  '- title：一句话说明验证什么',
  '- source：{"kind":"prd","ref":"用户给的来源"}',
  '- precondition：动作数组，到达目标页面前要做的事（可为空数组）',
  '- action：动作数组，真正要执行的操作（可为空数组）',
  '- assertions：断言数组，至少一条',
  '- priority："P0" | "P1" | "P2"',
  '',
  '动作只允许这两种（PRD 里没有坐标，不许编造 tap / swipe 的坐标）：',
  '{"type":"wait","ms":数字}',
  '{"type":"key","code":"back"|"home"}',
  '',
  '断言只允许这六种：',
  '{"kind":"element-exists","selector":{"text":"文案","type":"可选类型","region":"top|bottom|left|right|center 可选","index":"可选非负整数"}}',
  '{"kind":"text-equals","selector":{...},"expected":"完整文案"}',
  '{"kind":"text-contains","selector":{...},"expected":"片段"}',
  '{"kind":"log-contains","pattern":"日志片段","channel":"可选"}',
  '{"kind":"no-error-log","channels":["可选"]}',
  '{"kind":"visual","prompt":"给视觉模型的问题","expected":"期望看到什么"}',
  '',
  '规则：',
  '1. 只从 PRD 明确写出的验收点出题；「背景」「目标」「改动范围」不是验收点。',
  '2. 不许编造 PRD 里没有的按钮、文案、页面。',
  '3. 每条定点必须能独立执行；需要先到某个页面时，在 precondition 里写 wait / key。',
  '4. 输出 3~8 条，P0 优先。',
].join('\n');

/** 模型爱套 ```json 围栏：剥掉，剥不掉就原样返回交给 JSON.parse 报错。 */
export function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  const firstBreak = trimmed.indexOf('\n');
  const lastFence = trimmed.lastIndexOf('```');
  if (firstBreak === -1 || lastFence <= firstBreak) return trimmed;
  return trimmed.slice(firstBreak + 1, lastFence).trim();
}

/**
 * 把 PRD 正文解析成定点。
 * 失败一律抛错，不返回「部分成功」：半份定点跑出来的结论比没跑更误导。
 */
export async function parsePrd(
  markdown: string,
  options: ParsePrdOptions,
): Promise<VerificationPoint[]> {
  const body = markdown.trim();
  if (body === '') {
    throw new Error('PRD 正文为空：没有内容可解析（检查 intake 是否取到了 body）');
  }
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  if (body.length > maxChars) {
    throw new Error(
      'PRD 正文 ' +
        body.length +
        ' 字符，超过上限 ' +
        maxChars +
        '：请拆分 PRD 或调大 --max-chars（不截断，截断会静默丢需求）',
    );
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: '来源 ref：' + options.ref + '\n\nPRD 正文：\n\n' + body },
  ];
  const answer = await options.client.complete(messages);
  const json = stripCodeFence(answer);

  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      '模型返回的不是合法 JSON（' + reason + '）。前 ' + ERROR_SNIPPET + ' 字符：' + json.slice(0, ERROR_SNIPPET),
    );
  }

  const points = parsePoints(raw);
  // source 统一写死：模型自报的 ref 不可信，可追溯性必须指回真实来源
  return points.map((point) => ({ ...point, source: { kind: 'prd', ref: options.ref } }));
}
