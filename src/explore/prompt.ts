/**
 * 探索决策 prompt（docs/05 §3.7）。
 *
 * 只把「布局树里有什么」告诉模型：不给坐标、不给 selector、不给业务文案表。
 * 模型只能回元素下标或 back / scroll，动作由确定性代码翻（docs/07 准则 1 + 4）。
 */
import { createHash } from 'node:crypto';
import type { ChatMessage } from '../inference/index.js';
import type { UiElement } from '../perception/index.js';
import type { DecideInput } from './types.js';

/** 历史只带最近这么多步：再长对决策没帮助，只是烧 token。 */
const HISTORY_LIMIT = 10;

const SYSTEM_PROMPT = [
  '你是一个移动 App 的探索测试员，只负责决定「下一步点哪里」。',
  '你的目标是把**被测 App** 的页面与入口走一遍；操作手机系统（相机 / 相册 / 设置 / 浏览器）不算探索成果。',
  '规则：',
  '1. 只能从用户消息给出的「可点击元素」清单里选，elementIndex 必须是清单里的编号。',
  '2. 也可以选 key（back / home）或 scroll（up / down）。',
  '3. 不要选「本页已试过」的动作。',
  '4. 优先去没去过的页面、点没点过的入口；同一页面反复点同一个东西没有价值。',
  '5. 不要点「进去就收不回来」的入口：浏览器、开发调试、系统设置、跳转路由。',
  '6. 扫码 / 相册这类「选完就回来」的入口最多点一次；点进去后只走最短路径完成选择并返回，不要在系统应用里继续逛。',
  '7. 如果当前页面是系统应用（相册 / 相机 / 文件选择器），只允许：选一张图、点确定/完成/使用、返回；禁止查看属性/详情/编辑/分享/更多，禁止滚动浏览。',
  '8. 只输出 JSON，不要解释，不要代码围栏。',
  '输出格式：',
  '{"candidates":[{"elementIndex":0,"score":0.9,"reason":"..."},{"scroll":"down","score":0.2,"reason":"..."}],"reason":"..."}',
  'candidates 最多 5 条，按 score 从高到低；score 是 0~1 的小数。',
].join('\n');

export interface DecisionPrompt {
  messages: ChatMessage[];
  /** 落盘用：同一份输入必须得到同一个 hash，便于复核「当时喂了什么」 */
  hash: string;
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

export function buildDecisionPrompt(input: DecideInput, elements: UiElement[]): DecisionPrompt {
  const lines: string[] = [];
  lines.push('当前页面指纹：' + input.observation.signature);
  if (input.offApp !== undefined) {
    lines.push(
      '注意：当前不在被测 App，前台是 ' +
        input.offApp.packageName +
        '（受控子流程，第 ' +
        input.offApp.steps +
        '/' +
        input.offApp.maxSteps +
        ' 步）。',
    );
    lines.push('只允许完成当前选择流程：选一张图 → 确定/完成/使用 → 返回；找不到就只输出 key=back。');
    lines.push('禁止：属性、详细信息、编辑、分享、更多、设置、管理、滚动浏览。');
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
