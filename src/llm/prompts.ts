/**
 * LLM prompts 模块。
 *
 * 集中维护视觉理解、探索决策等场景使用的 prompt 常量。
 */

/**
 * 视觉理解 prompt。
 *
 * 用于指导视觉模型分析移动 app 截图，输出结构化的页面描述。
 *
 * 模型需返回包含以下字段的 JSON：
 * - `page_type`：页面类型（首页、商品列表页、商品详情页、搜索页等）。
 * - `elements`：可交互元素数组，每个元素含 `type`、`text`、`bbox`。
 * - `visible_text`：页面所有可见文字，按阅读顺序用空格拼接。
 */
export const VISION_ANALYZE_PROMPT = `你是一个移动 app 页面分析助手。请仔细分析这张手机截图，输出结构化的页面描述。

要求：
1. page_type: 判断当前页面类型（如：首页、商品列表页、商品详情页、搜索页、搜索结果页、购物车页、个人中心页、登录页、表单页、弹窗等）
2. elements: 识别页面上的可交互元素，每个元素包含：
   - type: 元素类型（button/card/tab/input/image/text/link）
   - text: 元素显示的文字（如果有）
   - bbox: 元素边界框 [x, y, width, height]（基于截图的像素坐标，左上角为原点）
3. visible_text: 页面上所有可见的文字内容（按阅读顺序拼接，用空格分隔）

注意：
- bbox 坐标必须基于截图的实际像素尺寸
- 只识别可交互元素（可点击的按钮、链接、卡片、输入框、tab 等），不要识别纯文本
- 如果元素没有文字，text 字段留空字符串

输出 JSON 格式：
{
  "page_type": "页面类型",
  "elements": [
    {"type": "button", "text": "搜索", "bbox": [x, y, width, height]}
  ],
  "visible_text": "页面可见文字"
}`;

/**
 * 探索决策 prompt（占位）。
 *
 * 用于 Task 6 的探索决策模块，内容由 Task 6 实现填充。
 */
export const EXPLORE_DECISION_PROMPT = '';
