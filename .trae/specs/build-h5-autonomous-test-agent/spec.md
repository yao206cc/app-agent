# H5 自主测试 Agent 系统 Spec

## Why

现有 JS 错误收集系统只能覆盖脚本层异常，无法发现容器注入异常、接口携带问题、关键元素变动、视觉渲染失败等"看得见但报不上来"的问题。需要一个完全拟人、自主探索、自主学习的 Agent，从 app 启动开始像真人测试员一样逛 app、发现异常、沉淀知识，最终实现可持续的自动化巡检。

## What Changes

### 一期 MVP：能逛的 Agent
- Appium 设备控制层（连接、启动 app、截图、点击、滑动、回退）
- 双模型协作：视觉模型理解页面 + DeepSeek 决策下一步
- 好奇心驱动探索循环（看→想→做→反馈）
- 状态指纹去重，防循环
- 步数/深度上限，防失控
- 动作历史日志

### 二期：逛得更棒
- 探索图谱（页面节点 + 跳转边）
- 元素语义库（这个按钮是干什么的）
- 页面类型归纳（LLM 自主分类，不预设）
- 换搜索词、换入口等智能探索策略
- 探索覆盖率统计与可视化
- 分层记忆（热/温/冷）

### 三期：信息收集
- WebView 检测与 context 切换
- CDP 数据采集（cookie/网络/console/performance）
- JS 探针注入（img 状态、交互元素、遮罩检测）
- DOM 清洗与快照化
- 时序记忆存储（页面历史快照）
- 离线归纳任务（更新图谱/语义/分类）

### 四期：测试系统
- 异常检测层（硬规则 + LLM 判断）
  - HTTP 5xx/4xx
  - cookie 未注入/未携带
  - JS 报错
  - 图片裂图
  - 白屏
  - 布局错乱
  - 关键元素缺失
  - 价格波动合理性
  - DOM 结构异常
- 历史基线对比（今天 vs 昨天）
- 证据驱动报告（每条异常附截图+DOM+网络证据）
- 人工校验闭环（真异常/误报/业务变更）
- 反馈库 + few-shot 学习
- 危险操作拦截（支付/退出/删除）

## Impact

- Affected code: 全新项目，从零搭建于 `d:\workspace\ai-agent`
- 依赖外部服务：Appium 2.x、视觉模型 API、DeepSeek API
- 依赖客户端配合：WebView 远程调试开启、容器 cookie 字段清单

## 技术栈

| 层 | 技术 | 说明 |
|----|------|------|
| 语言 | TypeScript (Node.js 20+) | 全栈 TS |
| 设备控制 | Appium 2.x + webdriverio | 跨平台、TS 原生 |
| LLM 协议 | OpenAI 兼容 SDK | 可切 GPT-4o/Qwen-VL/DeepSeek |
| 视觉模型 | Qwen-VL-Max（起步）/ GPT-4o（进阶） | 看截图、识别元素 |
| 推理模型 | DeepSeek V3 | 探索决策、异常判断 |
| CDP 采集 | chrome-remote-interface | WebView 内深度数据 |
| 存储 | SQLite (better-sqlite3) + 文件系统 | 轻量起步 |
| 向量检索（四期） | sqlite-vss 或外部向量库 | 反馈库 few-shot 检索 |

## 整体架构

```
┌─ 探索主循环（explorer.ts）─────────────────────┐
│  while (step < maxSteps) {                     │
│    snapshot = collect()                        │
│    store(snapshot)                             │
│    if (visited) { back(); continue }           │
│    decision = decide(snapshot)                 │
│    execute(decision.action)                    │
│  }                                             │
└────────────────────────────────────────────────┘
       │              │              │
       ▼              ▼              ▼
┌─ collector/ ─┐ ┌─ driver/ ──┐ ┌─ llm/ ─────┐
│ snapshot.ts  │ │ appium.ts  │ │ vision.ts  │
│ dom.ts       │ │ (webdriver)│ │ reasoning  │
│ cdp.ts       │ │            │ │  .ts       │
│ probe.ts     │ │            │ │ prompts.ts │
└──────────────┘ └────────────┘ └────────────┘
       │
       ▼
┌─ memory/ ──────────────────────────────────────┐
│ state-store.ts    状态指纹（热记忆）            │
│ explore-graph.ts  探索图谱（温记忆）            │
│ element-semantic  元素语义库（温记忆）          │
│ page-history.ts   时序记忆（冷记忆）            │
│ feedback-store    人工反馈（冷记忆）            │
└────────────────────────────────────────────────┘
       │
       ▼
┌─ storage/ ─────────────────────────────────────┐
│ sqlite.ts        索引                          │
│ filesystem.ts    截图/快照文件                 │
└────────────────────────────────────────────────┘
       │
       ▼
┌─ detector/（四期）─────────────────────────────┐
│ rules.ts         硬规则检测                    │
│ llm-judge.ts     LLM 软异常判断                │
│ baseline.ts      历史基线对比                  │
└────────────────────────────────────────────────┘
       │
       ▼
┌─ reporter/（四期）─────────────────────────────┐
│ report.ts        异常报告生成                  │
│ review-queue.ts  人工校验入口                  │
└────────────────────────────────────────────────┘
```

## 双模型协作流程

```
截图
  ↓
视觉模型（Qwen-VL / GPT-4o）
  输入：截图
  输出：页面结构化描述 JSON
  {
    "page_type": "商品列表页",
    "elements": [
      {"type":"button","text":"搜索","bbox":[x,y,w,h]},
      {"type":"card","text":"iPhone 15","bbox":[...]}
    ],
    "visible_text": "精选好物 限时特价"
  }
  ↓
DeepSeek（决策）
  输入：页面描述 + 候选动作 + 历史动作 + 已访问状态
  输出：下一步动作 JSON
  {
    "action": "tap",
    "target": "搜索按钮",
    "reasoning": "搜索页未访问过，探索价值高",
    "curiosity_score": 8,
    "scores": {"novelty":9,"info_gain":8,"business":7,"risk":2}
  }
  ↓
Appium 执行
  ↓
回到截图，循环
```

## 记忆系统设计

### 分层记忆

| 层 | 内容 | 存取方式 | 生命周期 |
|----|------|---------|---------|
| 热记忆 | 最近 5 步动作、当前页面描述 | 塞 LLM 上下文 | 单次会话 |
| 温记忆 | 探索图谱、元素语义库、页面分类 | 检索后塞 LLM | 跨会话，可更新 |
| 冷记忆 | 时序快照、人工反馈 | 按需检索 | 永久 |

### 探索图谱

```
节点：页面状态（指纹 + page_type + 关键元素摘要）
边：动作（action + target + led_to_page）

首页 --tab:商品--> 商品列表页 --tap:搜索框--> 搜索页 --input:手机--> 搜索结果页
                                                              |
                                                              +--input:电脑--> 搜索结果页2
```

作用：
- 知道哪些页面没去过（查漏补缺）
- 知道怎么回到某个页面（路径查找）
- 知道"换搜索词能去新页面"（边的模式识别）

### 元素语义库

```typescript
interface ElementKnowledge {
  page_fingerprint: string;
  element_id: string;          // 视觉位置 + 文本生成
  semantic_role: string;       // LLM 归纳：搜索入口/商品卡片/CTA按钮
  text_pattern: string;
  action_history: {
    step: number;
    led_to_page?: string;
  }[];
}
```

### 页面类型归纳（不预设，LLM 自主）

```
第 1 次访问 → LLM 描述："顶部搜索框，下面商品卡片列表"
第 5 次访问 → LLM 发现共性，归纳出"商品列表页"分类
第 20 次访问 → 形成稳定分类体系
```

定期跑离线归纳任务，LLM 复盘所有已见页面，更新分类。

### 时序记忆（三期/四期基础）

```typescript
interface PageHistory {
  page_fingerprint: string;
  snapshots: {
    timestamp: number;
    key_values: Record<string, string>;  // 价格、库存等
    dom_hash: string;
    screenshot_path: string;
  }[];
}
```

## 异常检测设计（四期）

### 检测分类

| 异常类型 | 通道 | 判断方式 | 例子 |
|---------|------|---------|------|
| 接口 5xx/4xx | CDP | 规则 | HTTP 500 |
| 接口未带 cookie | CDP | 规则 | 业务接口无 Cookie header |
| Cookie 未注入 | CDP | 规则 + LLM 学习 | 容器应注入字段缺失 |
| JS 报错 | CDP | 规则 | console.error |
| 图片裂图 | CDP 探针 | 规则 | naturalWidth=0 |
| 白屏 | CDP + 视觉 | 规则 | body 空 / LCP 超时 |
| 布局错乱 | 视觉 | LLM | 元素重叠错位 |
| 关键元素缺失 | DOM + 历史 | LLM | 价格不见了 |
| 价格波动 | DOM + 时序 | LLM | 平日突涨 50% |
| DOM 结构异常 | DOM + 时序 | hash diff + LLM | 结构大改 |
| 页面不可交互 | DOM + 视觉 | 规则 + LLM | 全屏遮罩 |

### 证据驱动

每条异常必须附：
- 截图
- DOM 片段
- 网络请求证据
- 历史对比数据
- LLM 推理理由
- 置信度（0-1）

### 人工校验闭环

```
LLM 报异常（带证据+置信度）
  ↓
人工标记：真异常 / 误报 / 业务正常变更
  ↓
反馈存库
  ↓
下次相似场景，检索历史反馈作为 few-shot
  ↓
LLM 持续校准
```

## 探索策略演化

| 阶段 | 策略 | 目标 |
|------|------|------|
| 冷启动（前 20 步） | 广度优先，多点 tab/入口 | 建立全局认知 |
| 稳定期（20-50 步） | 深度优先，钻进每个入口 | 填充探索图谱 |
| 成熟期（50+ 步） | 查漏补缺，找未访问节点 | 提升覆盖率 |

## 防失控机制

| 风险 | 应对 |
|------|------|
| 循环点击 | 状态指纹去重 + 连续重复检测 |
| 卡在某页 | 连续 3 次无新发现 → back |
| 危险操作 | 关键词降权（支付/退出/删除） |
| 探索过深 | 深度上限 + 回退 |
| LLM 输出异常 | JSON 解析失败 3 次 → 终止 |
| 总步数失控 | 硬上限 50 步（可配置） |

## ADDED Requirements

### Requirement: 设备连接与控制
系统 SHALL 通过 Appium 连接 Android 设备（真机或模拟器），支持启动指定 app、截图、点击坐标、滑动、返回等基础操作。

#### Scenario: 成功连接设备
- **WHEN** 配置正确的 Appium 服务器地址和设备 ID
- **THEN** 系统建立连接并能执行 `adb devices` 可见的设备

#### Scenario: 启动 app
- **WHEN** 提供 appPackage 和 appActivity
- **THEN** app 启动并停留在首个页面

### Requirement: 视觉模型页面理解
系统 SHALL 调用 OpenAI 兼容协议的视觉模型，输入截图，输出页面结构化描述（页面类型、可交互元素列表、可见文本）。

#### Scenario: 识别页面元素
- **WHEN** 传入首页截图
- **THEN** 返回 JSON 包含 page_type、elements（含 bbox 坐标）、visible_text

### Requirement: DeepSeek 探索决策
系统 SHALL 调用 DeepSeek（OpenAI 兼容协议），输入页面描述+候选动作+历史，输出下一步动作及好奇心评分。

#### Scenario: 选择高好奇心动作
- **WHEN** 候选包含"未访问的搜索入口"和"已访问的 tab"
- **THEN** 选择搜索入口，novelty 分数更高

### Requirement: 状态去重
系统 SHALL 对每个页面状态生成指纹，已访问状态触发回退，连续 3 次重复强制 back。

### Requirement: 探索图谱（二期）
系统 SHALL 维护页面节点 + 跳转边的图结构，支持路径查找和未访问节点识别。

#### Scenario: 换搜索词
- **WHEN** 搜索页 → 结果页（已访问）
- **THEN** agent 识别"换词可能产生新结果页"，回到搜索页输入新词

### Requirement: CDP 数据采集（三期）
系统 SHALL 在进入 WebView 后，通过 CDP 采集 cookie、网络请求、console 日志、performance 指标。

#### Scenario: 检测 cookie 注入
- **WHEN** 进入 H5 页面
- **THEN** 采集 document.cookie 和所有请求的 Cookie header

### Requirement: 异常检测（四期）
系统 SHALL 基于规则和 LLM 判断异常，每条异常附证据和置信度。

#### Scenario: 接口异常报告
- **WHEN** 业务接口返回 500
- **THEN** 生成异常报告含请求 URL、响应状态、截图、置信度

### Requirement: 人工校验闭环（四期）
系统 SHALL 提供人工校验入口，反馈存库后作为 few-shot 注入后续 LLM 判断。

## 风险与应对

| 风险 | 阶段 | 应对 |
|------|------|------|
| Appium + WebView + CDP 调通有坑 | 三期 | 客户端配合开远程调试，chromedriver 版本匹配 |
| LLM 幻觉报假异常 | 四期 | 强制证据引用 + 置信度阈值 + 人工复核 |
| 探索覆盖不全 | 二期 | 覆盖率统计 + 多轮探索 + 种子引导 |
| 冷启动误报多 | 四期 | 第一周"只报告不告警"学习模式 |
| 成本高 | 全期 | 简单判断走规则不调 LLM，DOM 清洗减 token |
| 双模型协作延迟 | 全期 | 视觉和决策串行，可考虑后期并行优化 |
| 不可见文本注入攻击 | 四期 | 截图不存 /sdcard/，input text 转义 |
| DeepSeek 非多模态 | 全期 | 视觉模型补位，双驱动架构 |

## 里程碑

| 里程碑 | 验证标准 |
|--------|---------|
| M1 - MVP 跑通 | agent 能自主逛 5 个不同页面，不卡死不循环 |
| M2 - 智能探索 | 换搜索词探索新页面，覆盖率统计可见 |
| M3 - 数据采集 | 一次访问产出完整快照（截图+DOM+CDP+探针） |
| M4 - 异常检测 | 能发现 5 类以上真实异常，附证据报告 |
| M5 - 学习闭环 | 误报率随人工反馈下降，覆盖率随多轮提升 |
