// UI 元素类型
export type UIElementType =
  | 'button'
  | 'card'
  | 'tab'
  | 'input'
  | 'image'
  | 'text'
  | 'link';

// UI 元素
export interface UIElement {
  type: UIElementType;
  text: string;
  bbox: [number, number, number, number]; // x, y, w, h
}

// 页面描述（视觉模型输出）
export interface PageDescription {
  page_type: string;
  elements: UIElement[];
  visible_text: string;
}

// 候选动作类型
export type CandidateActionType = 'tap' | 'swipe' | 'back' | 'wait' | 'input';

// 滑动方向
export type SwipeDirection = 'up' | 'down' | 'left' | 'right';

// 候选动作
export interface CandidateAction {
  action: CandidateActionType;
  target?: string;
  bbox?: [number, number, number, number];
  direction?: SwipeDirection;
  text?: string; // input 动作的文本
}

// 好奇心评分
export interface CuriosityScores {
  novelty: number; // 1-10
  info_gain: number; // 1-10
  business: number; // 1-10
  risk: number; // 1-10
}

// 决策结果
export interface Decision {
  action: CandidateAction;
  reasoning: string;
  curiosity_score: number;
  scores: CuriosityScores;
}

// 历史记录条目
export interface HistoryEntry {
  step: number;
  pageDesc: PageDescription;
  action: CandidateAction;
  reasoning: string;
  timestamp: number;
}

// 探索状态
export interface ExploreState {
  step: number;
  depth: number;
  visited: Set<string>;
  history: HistoryEntry[];
  currentApp: string;
  repeatCount: number;
}

// 快照（MVP 版本，三期会扩展）
export interface Snapshot {
  id: string;
  timestamp: number;
  step: number;
  app: { package: string; activity: string };
  context: 'NATIVE' | 'WEBVIEW';
  screenshotPath: string;
  pageDescription?: PageDescription;
  fingerprint: string;
}
