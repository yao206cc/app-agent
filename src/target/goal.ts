/**
 * 目标解析（docs/05 §3.12，阶段 7）。
 *
 * 两条输入汇到同一个出口：
 *   --goal 一句话 → GoalSpec
 *   --prd  正文   → Requirement[] + GoalSpec[]
 * 模型输出一律当脏数据：过 schema 校验，source 由我们统一写死（不许模型自报来源）。
 *
 * 本文件不碰网络、不碰设备：PRD 拉取在 cli（docs/09 Q10），鉴权不进本项目。
 */
import type { GoalSpec, Requirement } from '../contracts/index.js';
import { extractJsonValue, type ChatMessage, type InferenceClient } from '../inference/index.js';
import { parseGoalSpec, parseRequirementGoals } from './schema.js';

export interface GoalParseOptions {
  client: InferenceClient;
  /** 来源标识（一句话原文 / PRD 链接或文件路径），写进 source.ref */
  ref: string;
  /** 正文上限，超了直接报错而不是截断（截断会静默丢需求） */
  maxChars?: number;
}

export interface PrdGoals {
  requirements: Requirement[];
  goals: GoalSpec[];
}

const DEFAULT_MAX_CHARS = 20000;
const ERROR_SNIPPET = 200;

/** 断言白名单：与 target/schema.ts 的 ASSERTION_KINDS 保持一致，改一处必须改两处。 */
const ASSERTION_RULES = [
  '判据只允许这四种（不许坐标、不许 selector.type / region，除非同名元素确实需要区分）：',
  '{"kind":"element-exists","selector":{"text":"文案"}}',
  '{"kind":"text-equals","selector":{"text":"文案"},"expected":"完整文案"}',
  '{"kind":"text-contains","selector":{"text":"文案"},"expected":"片段"}',
  '{"kind":"visual","prompt":"看什么","expected":"期望"}',
].join('\n');

const GOAL_SYSTEM_PROMPT = [
  '你是移动 App 的目标解析器。用户会给一句话目标，你只输出一个 JSON 对象，不要解释、不要 Markdown 围栏。',
  '',
  '输出格式：',
  '{"objective":"一句话复述目标","successCriteria":[...],"hints":["入口或页面线索"],"forbidden":["明确不该点的文案"],"anchor":{"page":"页面/状态名","element":"该页独有元素文案"}}',
  'anchor 只在目标点名页面 / 状态时给；没点名页面就省略这个字段。',
  '',
  ASSERTION_RULES,
  '',
  '示例：',
  '{"objective":"确认购物车底部有全选和结算","successCriteria":[{"kind":"element-exists","selector":{"text":"全选"}},{"kind":"element-exists","selector":{"text":"结算"}}],"hints":["购物车"],"forbidden":[],"anchor":{"page":"购物车","element":"全选"}}',
  '注意：successCriteria 的每一项都必须是对象（kind + selector/expected 或 prompt/expected），不许写字符串。',
  '',
  '规则：',
  '1. 判据必须能在目标页面的**当前屏幕**直接看到；需要滚动 / 再点一次才出现的内容不要写进判据。',
  '1.1 目标点名了页面或状态（购物车 / 结算页 / 编辑态 / 详情页）时，必须给 anchor：page 写页面 / 状态名，element 写该页独有元素文案（该页独有的按钮或标题）；判据里必须有一条就是这个元素。只断言「京东自营」这类多处都有的文案，会在别的页面误判通过。',
  '2. 不许编造文案：目标里没提到的文案，只能写目标关键词本身（element-exists）。',
  '3. 优先 1~3 条确定性判据；只有颜色 / 图标 / 对齐这类必须看图的点才用 visual。',
  '4. hints 写「从首页怎么走到目标页」的入口文案（如 购物车 / 我的 / 商品详情），不确定就留空数组。',
  '5. forbidden 写明确不能点的动作（提交订单 / 立即购买 / 删除 / 退出登录），没有就留空数组；**不要写判据里要求出现的文案**（判据要看到它，禁止点它只会让探索绕路）。',
  '6. 只输出 JSON。',
].join('\n');

const PRD_SYSTEM_PROMPT = [
  '你是 PRD 覆盖分析器。用户会给一份 PRD 正文，你只输出一个 JSON 数组，不要解释、不要 Markdown 围栏。',
  '',
  '每条需求字段固定：',
  '- id：短横线小写英文，如 cart-badge-plus-one',
  '- text：PRD 原文片段（可截断，不许改写）',
  '- expectation：预期表现（用户能看到什么：入口文案 / 页面标题 / 状态 / 数字变化）',
  '- priority："P0" | "P1" | "P2"',
  '- verifiability："deterministic"（有明确文案/元素）| "visual"（只能看图）| "manual"（需人工判断，如「体验流畅」）',
  '- goal：{"objective":"...","successCriteria":[...],"hints":[...],"forbidden":[...],"anchor":{"page":"...","element":"..."}}；anchor 只在需求点名页面 / 状态时给；manual 需求不要给 goal',
  '',
  ASSERTION_RULES,
  '',
  '示例（一条需求）：',
  '{"id":"cart-self-label","text":"自营归堆标题文案为京东自营","expectation":"购物车自营归堆标题显示「京东自营」","priority":"P0","verifiability":"deterministic","goal":{"objective":"确认购物车自营归堆标题为「京东自营」","successCriteria":[{"kind":"text-equals","selector":{"text":"京东自营"},"expected":"京东自营"},{"kind":"element-exists","selector":{"text":"全选"}}],"hints":["购物车"],"forbidden":[],"anchor":{"page":"购物车","element":"全选"}}}',
  '注意：successCriteria 的每一项都必须是对象（kind + selector/expected 或 prompt/expected），不许写字符串。',
  '',
  '规则：',
  '1. 只拆「可验收的功能点」：背景、目标、改动范围、排期、埋点方案不是需求。',
  '2. 不许编造 PRD 里没有的按钮、文案、页面。',
  '3. 判据必须能在目标页面的**当前屏幕**直接看到；长列表 / 需要滚动才出现的内容不要写进判据。',
  '3.1 需求点名了页面或状态（购物车 / 结算页 / 编辑态 / 详情页）时，goal 必须给 anchor：page 写页面 / 状态名，element 写该页独有元素文案（该页独有的按钮或标题）；判据里必须有一条就是这个元素。只断言「京东自营」这类多处都有的文案，会在别的页面误判通过。',
  '4. 一条需求 1~2 条判据；不要为了凑数把同一个点拆成多条。',
  '5. forbidden 不要写判据里要求出现的文案（判据要看到它，禁止点它只会让探索绕路）。',
  '6. 输出 3~8 条，P0 优先；全是 manual 的 PRD 不要硬拆。',
  '7. 只输出 JSON 数组。',
].join('\n');

function checkBody(body: string, maxChars: number, label: string): string {
  const trimmed = body.trim();
  if (trimmed === '') {
    throw new Error(label + '为空：没有内容可解析（检查 intake 是否取到了 body）');
  }
  if (trimmed.length > maxChars) {
    throw new Error(
      label +
        ' ' +
        trimmed.length +
        ' 字符，超过上限 ' +
        maxChars +
        '：请拆分或调大 --max-chars（不截断，截断会静默丢需求）',
    );
  }
  return trimmed;
}

function parseJson(answer: string): unknown {
  const json = extractJsonValue(answer);
  try {
    return JSON.parse(json);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      '模型返回的不是合法 JSON（' + reason + '）。前 ' + ERROR_SNIPPET + ' 字符：' + json.slice(0, ERROR_SNIPPET),
    );
  }
}

/**
 * 解析模型输出；schema 校验失败时带着错误重问一次（只重试一次）。
 *
 * 模型偶尔把 successCriteria 写成字符串数组——这是格式偏差，不是「需求不存在」，
 * 直接整轮失败会让一份 PRD 白跑。重试仍失败就抛错，不静默丢需求。
 */
async function parseWithRetry<T>(
  client: InferenceClient,
  messages: ChatMessage[],
  parse: (value: unknown) => T,
): Promise<T> {
  const answer = await client.complete(messages);
  try {
    return parse(parseJson(answer));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const retryMessages: ChatMessage[] = [
      ...messages,
      { role: 'assistant', content: answer },
      {
        role: 'user',
        content:
          '上一轮输出不符合 schema：' +
          reason +
          '。请只输出修正后的 JSON（不要解释、不要 Markdown 围栏），字段与示例完全一致。',
      },
    ];
    const retry = await client.complete(retryMessages);
    return parse(parseJson(retry));
  }
}

/** 一句话目标 → GoalSpec。 */
export async function parseGoal(text: string, options: GoalParseOptions): Promise<GoalSpec> {
  const body = checkBody(text, options.maxChars ?? DEFAULT_MAX_CHARS, '目标');
  const messages: ChatMessage[] = [
    { role: 'system', content: GOAL_SYSTEM_PROMPT },
    { role: 'user', content: '目标：' + body },
  ];
  return parseWithRetry(options.client, messages, (value) => parseGoalSpec(value, options.ref));
}

/** PRD 正文 → 需求条目 + 目标。失败一律抛错，不返回「部分成功」。 */
export async function parseRequirements(
  markdown: string,
  options: GoalParseOptions,
): Promise<PrdGoals> {
  const body = checkBody(markdown, options.maxChars ?? DEFAULT_MAX_CHARS, 'PRD 正文');
  const messages: ChatMessage[] = [
    { role: 'system', content: PRD_SYSTEM_PROMPT },
    { role: 'user', content: '来源 ref：' + options.ref + '\n\nPRD 正文：\n\n' + body },
  ];
  return parseWithRetry(options.client, messages, (value) => parseRequirementGoals(value, options.ref));
}

