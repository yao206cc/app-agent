/**
 * 页面状态契约（docs/05 §2.2）。
 *
 * perception 的产出、runner 的输入、judge 的判据都走这里。
 * 布局树是"结构化元素"，不是原始 XML：原始格式属于 device 层细节。
 */

/** 布局树节点。bounds 用绝对像素，clickable 表示该节点自身可点击。 */
export interface LayoutNode {
  text?: string;
  type?: string;
  /** 勾选态（Checkbox 才有）：登录前判断协议是否已勾，避免反向取消 */
  checked?: boolean;
  /** 焦点态（输入框才有）：点完到键盘弹出有动画，焦点没到就发按键会被吞掉 */
  focused?: boolean;
  bounds: { left: number; top: number; right: number; bottom: number };
  clickable: boolean;
  children: LayoutNode[];
}

/** 一次观测的结果。 */
export interface PageState {
  /** 页面指纹，用于判断"是不是同一个页面" */
  signature: string;
  /** 截图（本地路径 + 尺寸） */
  screenshot: { path: string; width: number; height: number };
  /** 布局树（结构化元素）；拿不到时为 null，不许伪造空树 */
  layout: LayoutNode | null;
  /** 视觉模型给出的自然语言描述（可选） */
  description?: string;
  /** 采集时间（ISO 8601） */
  capturedAt: string;
}
