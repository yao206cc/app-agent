/**
 * 目标驱动决策 prompt（docs/05 §3.12）。
 *
 * 与好奇心 prompt 的区别：多了目标与判据，并要求模型回答「当前在哪 / 离目标多远」。
 * 仍然只给元素清单，不给坐标、不给 selector：动作由确定性代码翻（docs/07 准则 1）。
 */
import { createHash } from 'node:crypto';
import type { Assertion } from '../contracts/index.js';
import type { ChatMessage } from '../inference/index.js';
import type { UiElement } from '../perception/index.js';
import type { GoalDecideInput } from './types.js';

/** 历史只带最近这么多步：再长对决策没帮助，只是烧 token。 */
const HISTORY_LIMIT = 10;

const SYSTEM_PROMPT = [
  '你是一个移动 App 的目标驱动测试员。用户给一个目标，你要决定「下一步点哪里」才能到达并验证它。',
  '',
  '规则：',
  '1. 只能从用户消息给出的「可点击元素」清单里选，elementIndex 必须是清单里的编号。',
  '2. 也可以选 key（back / home）或 scroll（up / down）。滚动必须写成 {"scroll":"down"} 或 {"scroll":"up"}；不要写 {"key":"scroll"}（没有方向会被丢弃）。',
  '3. 不要选「本页已试过」的动作；重复点同一个东西没有价值。滚动是例外：同一页同一方向最多可以滚 3 次，用来翻长页面。',
  '4. 优先靠近目标：先判断当前页面离目标差什么，再选最能缩小差距的入口。',
  '5. 不要点「进去就收不回来」的入口：浏览器、开发调试、系统设置、跳转路由；不要点 forbidden 里的文案。',
  '6. 如果你判断**当前页面已经满足目标**，goalReached=true，candidates 可以是空数组；但最终结论由系统复核，你的判断只是候选。',
  '7. 如果当前页面怎么点都到不了目标，选 key=back 回上一页，不要原地打转。',
  '8. 只输出 JSON，不要解释，不要代码围栏。',
  '',
  '输出格式：',
  '{"assessment":"当前在哪个页面、离目标还差什么","goalReached":false,"candidates":[{"elementIndex":0,"score":0.9,"reason":"..."}],"reason":"..."}',
  '滚动示例：{"assessment":"...","goalReached":false,"candidates":[{"scroll":"down","score":0.9,"reason":"..."}],"reason":"..."}',
  'candidates 最多 5 条，按 score 从高到低；score 是 0~1 的小数。',
].join('\n');

export interface GoalPrompt {
  messages: ChatMessage[];
  /** 落盘用：同一份输入必须得到同一个 hash，便于复核「当时喂了什么」 */
  hash: string;
}

/** 判据翻成人话：模型看得懂「要验证什么」，但判不了对错（判对错是 judge 的事）。 */
export function describeAssertion(assertion: Assertion): string {
  switch (assertion.kind) {
    case 'element-exists':
      return '页面上有「' + (assertion.selector.text ?? assertion.selector.type ?? '?') + '」';
    case 'text-equals':
      return '「' + (assertion.selector.text ?? '?') + '」的文案等于「' + assertion.expected + '」';
    case 'text-contains':
      return '「' + (assertion.selector.text ?? '?') + '」的文案包含「' + assertion.expected + '」';
    case 'visual':
      return '截图里能看到：' + assertion.prompt + '（期望：' + assertion.expected + '）';
    case 'log-contains':
      return '日志包含「' + assertion.pattern + '」';
    case 'no-error-log':
      return '日志里没有错误';
  }
}

function describeElement(element: UiElement, index: number): string {
  return (
    index +
    ' | ' +
    (element.text ?? element.label ?? '(无文案)') +
    ' | ' +
    (element.type ?? '?') +
    ' | ' +
    element.region
  );
}

export function buildGoalPrompt(input: GoalDecideInput, elements: UiElement[]): GoalPrompt {
  const lines: string[] = [];
  lines.push('目标：' + input.goal.objective);
  lines.push('判据（系统会逐条复核，你不需要自己判对错）：');
  for (const criterion of input.goal.successCriteria) {
    lines.push('- ' + describeAssertion(criterion));
  }
  if (input.goal.anchor !== undefined) {
    lines.push(
      '页面锚点：' +
        input.goal.anchor.page +
        ' · 「' +
        input.goal.anchor.element +
        '」（判据必须在这个页面上验证）',
    );
  }
  if (input.goal.hints !== undefined && input.goal.hints.length > 0) {
    lines.push('线索（入口 / 页面名）：' + input.goal.hints.join(' / '));
  }
  if (input.goal.forbidden !== undefined && input.goal.forbidden.length > 0) {
    lines.push('禁止点击：' + input.goal.forbidden.join(' / '));
  }
  if (input.memoryHints !== undefined && input.memoryHints.length > 0) {
    lines.push('历史经验（只影响先试哪条路，不是判据）：');
    for (const hint of input.memoryHints) lines.push('- ' + hint);
  }

  lines.push('');
  lines.push('当前页面指纹：' + input.observation.signature);
  if (input.observation.title !== undefined) {
    lines.push('当前页面：' + input.observation.title + '（启发式标签，仅供参考）');
  }
  lines.push('可点击元素（elementIndex | 文案 | 类型 | 区域）：');
  elements.forEach((element, index) => {
    lines.push(describeElement(element, index));
  });

  if (input.tried.length > 0) {
    lines.push('本页已试过（不要再选）：' + input.tried.join(', '));
  }

  if (input.history.length > 0) {
    lines.push('最近走过的路（步号 | 动作前页面 | 动作 | 动作后页面）：');
    for (const entry of input.history.slice(-HISTORY_LIMIT)) {
      lines.push(
        entry.stepIndex +
          ' | ' +
          entry.pageSignature +
          ' | ' +
          entry.actionKey +
          ' | ' +
          (entry.nextSignature ?? '(执行失败)'),
      );
    }
  }

  const user = lines.join('\n');
  const hash = createHash('sha256').update(SYSTEM_PROMPT + '\n' + user).digest('hex');
  return {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: user },
    ],
    hash,
  };
}

