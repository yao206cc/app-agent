/**
 * git diff → 定点（docs/08 §三 阶段 5，契约见 docs/05 §3.3.3）。
 *
 * 输入是**已经取到的 unified diff 文本**：`git diff` 由 cli 侧执行（`cli/diff-intake.ts`），
 * 本文件不执行命令、不读仓库、不知道分支名（docs/04 §6.3 intake 边界）。
 * 模型输出一律当脏数据：过 parsePoints 校验，source 由我们统一写死。
 */
import type { VerificationPoint } from '../contracts/index.js';
import { stripCodeFence, type ChatMessage, type InferenceClient } from '../inference/index.js';
import { parsePoints } from './schema.js';

export interface ParseDiffOptions {
  client: InferenceClient;
  /** 来源标识（`<repo>/<range>` 或 `<repo>/worktree`），会写进每条定点的 source.ref */
  ref: string;
  /** diff 文本上限，超了直接报错而不是截断（截断会静默丢改动） */
  maxChars?: number;
  /**
   * 已知数据态 id（来自知识库 data/states/，docs/05 §3.5）。
   * 空 = 不许出条件分支定点：没有可构造的状态，出了只能判成假失败（2026-11-10 实测）。
   */
  knownStates?: string[];
}

/** diff 比 PRD 长得多，默认上限放宽到 6 万字符。 */
const DEFAULT_MAX_CHARS = 60000;
const ERROR_SNIPPET = 200;

const BASE_PROMPT = [
  '你是测试定点生成器。用户会给一段 git unified diff，你只输出一个 JSON 数组，不要解释、不要 Markdown 围栏。',
  '',
  '每条定点字段固定：',
  '- id：短横线小写英文，如 cart-empty-text',
  '- title：一句话说明验证什么，带上改动位置（页面/组件名），如「售后评价页-已评价空态文案」',
  '- source：{"kind":"diff","ref":"用户给的来源"}',
  '- precondition：动作数组，到达目标页面前要做的事（可为空数组）',
  '- action：动作数组，真正要执行的操作（可为空数组）',
  '- assertions：断言数组，至少一条',
  '- priority："P0" | "P1" | "P2"',
  '- dataState：可选，数据态 id；只有「依赖接口字段为空 / 异常数据」的条件分支才写，且必须来自已知数据态清单',
  '',
  '动作只允许这四种（diff 里没有坐标，不许编造 tap / swipe 的坐标）：',
  '{"type":"wait","ms":数字}',
  '{"type":"key","code":"back"|"home"}',
  '{"type":"tapText","selector":{"text":"按钮或 tab 的文案","region":"可选 top|bottom|left|right|center"}}',
  '{"type":"scroll","direction":"up"|"down","distanceRatio":0.6}',
  '',
  '断言只允许这四种：',
  '{"kind":"element-exists","selector":{"text":"文案"}}',
  '{"kind":"text-equals","selector":{...},"expected":"完整文案"}',
  '{"kind":"text-contains","selector":{...},"expected":"片段"}',
  '{"kind":"visual","prompt":"问模型看什么","expected":"期望看到什么"}',
  '',
  '规则：',
  '1. 只从**用户可见的行为变化**出题：新增/修改的文案、按钮、入口、展示字段、空态/错误态、交互流程。',
  '2. 纯重构、类型定义、注释、样式变量、埋点字段透传、日志上报、依赖升级 → 不出题。',
  '3. 断言里的文案必须能在 diff 的 `+` 行里找到（去掉前导 `+` 和引号后逐字比对）；找不到就是编造，不许写。',
  '4. 整个 diff 没有用户可见变化 → 输出空数组 []，不要硬凑定点。',
  '5. 埋点类改动没有日志通道，只能断言元素/文案在不在；不许输出 log-contains / no-error-log。',
  '6. 只对 `+` 行（新增/修改）的行为出题；上下文行（未改动的代码）不算改动，哪怕它就在 hunk 里。',
  '7. 每条定点必须能独立执行；需要先到某个页面或切状态时，在 precondition 里写 tapText / wait / key。',
  '8. 输出 3~8 条，P0 优先；不足 3 条就按实际数量输出，不要凑数。',
  '9. 断言优先用确定性类型（element-exists / text-contains / text-equals）；只有文案由服务端下发、无法预知时才用 visual，且只问「看得见 / 看不见」，不要问颜色值、间距、符号重复这类像素级细节。',
  '10. selector 默认只写 text。只有同名元素确实需要区分时才加 region；不确定就不要写，写错 region 会直接定位失败。',
  '11. 断言只匹配当前屏幕（视口）里的元素：长页面目标可能在首屏之外时，先在 action 里加一次 {"type":"scroll","direction":"down","distanceRatio":0.5} 再断言；页面标题、第一屏的分组标题不要加 scroll。',
  '12. 不许从 class 名推断视觉表现：`payment-container-top` 这类名字看着像分隔线，实际样式可能只是 padding 占位。分隔线、间距、对齐、字号一律不出题，只能断言「文案/元素在不在」。',
  '13. 条件分支：`payTitle` 为空才隐藏、`paymentType` 缺失才降级这类「依赖接口字段为空 / 异常数据」的分支，真机默认数据下不可达。给了已知数据态清单时，这类定点必须写 dataState（id 只能取自清单，不许自造）；清单为空时不许出这类定点，只对默认数据下可见的路径出题。',
].join('\n');

/**
 * 已知数据态清单随调用方变（来自知识库），所以 prompt 不能是模块常量。
 * 清单为空也要明说「无」：模型看到空清单才会放弃条件分支，看不到就会自己编 id。
 */
function buildSystemPrompt(knownStates: string[]): string {
  const list = knownStates.length === 0 ? '（无）' : knownStates.join(' / ');
  return [
    BASE_PROMPT,
    '',
    '已知数据态清单：' + list,
    '清单为空时，任何「字段为空才隐藏」这类分支都不许出题；清单非空时，这类定点必须写 dataState 且只能取清单里的 id。',
  ].join('\n');
}

/**
 * 把 unified diff 解析成定点。
 * 失败一律抛错，不返回「部分成功」：半份定点跑出来的结论比没跑更误导。
 * 「diff 里没有用户可见变化」也抛错——空数组会被误当成「改动没问题」。
 */
export async function parseDiff(
  text: string,
  options: ParseDiffOptions,
): Promise<VerificationPoint[]> {
  const body = text.trim();
  if (body === '') {
    throw new Error('diff 为空：没有改动可解析（检查 intake 的 --range / --staged / --file）');
  }
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  if (body.length > maxChars) {
    throw new Error(
      'diff 文本 ' +
        body.length +
        ' 字符，超过上限 ' +
        maxChars +
        '：请缩小 --range 或调大 --max-chars（不截断，截断会静默丢改动）',
    );
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(options.knownStates ?? []) },
    { role: 'user', content: '来源 ref：' + options.ref + '\n\nunified diff：\n\n' + body },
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

  if (Array.isArray(raw) && raw.length === 0) {
    throw new Error(
      'diff 里没有用户可见的行为变化：模型输出空数组。' +
        '纯重构 / 类型 / 注释 / 埋点透传改动不产生定点，请换一段包含文案或交互变化的 diff',
    );
  }

  const points = parsePoints(raw);
  const known = new Set(options.knownStates ?? []);
  for (const point of points) {
    if (point.dataState === undefined) continue;
    if (known.size === 0) {
      throw new Error(
        '定点 ' + point.id + ' 写了 dataState，但调用方没给已知数据态清单：' +
          '先在知识库登记该状态（npm run demo:state -- --set ...），否则这条定点在真机上不可执行',
      );
    }
    if (!known.has(point.dataState)) {
      throw new Error(
        '定点 ' + point.id + ' 的 dataState「' + point.dataState + '」不在知识库里：可选 ' + [...known].join(' / '),
      );
    }
  }
  // source 统一写死：模型自报的 ref 不可信，可追溯性必须指回真实来源
  return points.map((point) => ({ ...point, source: { kind: 'diff', ref: options.ref } }));
}
