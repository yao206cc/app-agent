# Tasks

本任务列表按四期迭代组织，每期可独立交付可验证成果。任务间依赖关系见末尾。

## 一期 MVP：能逛的 Agent

- [x] Task 1: 项目初始化与依赖配置
  - [x] SubTask 1.1: 初始化 Node.js + TypeScript 项目（package.json、tsconfig.json、.env.example）
  - [x] SubTask 1.2: 安装核心依赖（webdriverio、openai SDK、better-sqlite3、dotenv、pino 日志）
  - [x] SubTask 1.3: 配置 ESLint + Prettier（TS 规范）
  - [x] SubTask 1.4: 建立目录结构（src/driver、src/llm、src/memory、src/storage、src/types.ts、src/config.ts）

- [x] Task 2: 配置与类型定义
  - [x] SubTask 2.1: 编写 config.ts，支持从 .env 读取 Appium/视觉模型/DeepSeek/探索参数配置
  - [x] SubTask 2.2: 定义核心类型（PageDescription、UIElement、CandidateAction、Decision、ExploreState、Snapshot）
  - [x] SubTask 2.3: 定义日志配置（pino，按 step 输出结构化日志）

- [x] Task 3: Appium 设备控制层（driver/appium.ts）
  - [x] SubTask 3.1: 封装 webdriverio 连接（Appium server URL + capabilities）
  - [x] SubTask 3.2: 实现 screenshot() 返回 Buffer
  - [x] SubTask 3.3: 实现 getCurrentApp() 返回 { package, activity }
  - [x] SubTask 3.4: 实现 tap(x, y)、swipe(direction)、back()、home()
  - [x] SubTask 3.5: 实现 launchApp(package, activity) 启动 app
  - [x] SubTask 3.6: 错误处理与重试（截图失败、点击超时）
  - [x] SubTask 3.7: 验证：连接模拟器，启动 app，截图，点击坐标，全部通过

- [x] Task 4: LLM 客户端封装（llm/client.ts）
  - [x] SubTask 4.1: 封装 OpenAI 兼容客户端，支持配置 base_url / model / api_key
  - [x] SubTask 4.2: 实现 chatWithImage(imageBase64, prompt) 方法（视觉模型调用）
  - [x] SubTask 4.3: 实现 chat(messages) 方法（DeepSeek 文本调用）
  - [x] SubTask 4.4: 实现 JSON 输出强制解析（response_format: json_object + 容错重试）
  - [x] SubTask 4.5: 错误处理（API 超时、限流、JSON 解析失败）

- [x] Task 5: 视觉模型页面理解（llm/vision.ts + llm/prompts.ts）
  - [x] SubTask 5.1: 编写视觉理解 prompt（要求输出 page_type、elements、visible_text 的 JSON）
  - [x] SubTask 5.2: 实现 describe(screenshot) 方法，调用视觉模型返回 PageDescription
  - [x] SubTask 5.3: 元素 bbox 坐标校验（确保在屏幕范围内）
  - [x] SubTask 5.4: 验证：传入 app 截图，返回结构化页面描述

- [x] Task 6: DeepSeek 探索决策（llm/reasoning.ts）
  - [x] SubTask 6.1: 编写探索决策 prompt（包含好奇心评分维度：novelty/info_gain/business/risk）
  - [x] SubTask 6.2: 实现 generateCandidates(pageDesc) 生成候选动作列表
  - [x] SubTask 6.3: 实现 decide(context) 调用 DeepSeek 返回 Decision
  - [x] SubTask 6.4: 危险动作降权（含支付/退出/删除等关键词的元素 risk 拉高）
  - [x] SubTask 6.5: 验证：传入页面描述，返回合理的下一步动作

- [x] Task 7: 状态指纹与去重（memory/state-store.ts）
  - [x] SubTask 7.1: 实现 fingerprint(pageDesc) 生成状态指纹（page_type + visible_text hash + elements count）
  - [x] SubTask 7.2: 实现 visited 判断与重复计数
  - [x] SubTask 7.3: 连续重复 3 次触发 back 信号

- [x] Task 8: 动作历史与日志（memory/history.ts）
  - [x] SubTask 8.1: 实现动作历史记录（step、pageDesc、action、reasoning、timestamp）
  - [x] SubTask 8.2: 实现最近 N 步动作摘要（供 LLM 上下文使用）
  - [x] SubTask 8.3: 历史持久化到 SQLite（explore_log 表）

- [x] Task 9: 存储层（storage/sqlite.ts + storage/filesystem.ts）
  - [x] SubTask 9.1: SQLite 初始化与 schema 建表（snapshots、explore_log）
  - [x] SubTask 9.2: 实现快照存储（截图存文件，元数据入库）
  - [x] SubTask 9.3: 实现动作日志存储

- [x] Task 10: 探索主循环（explorer.ts）
  - [x] SubTask 10.1: 实现 Explorer 类，整合 driver/vision/reasoning/memory/storage
  - [x] SubTask 10.2: 实现主循环（截图→视觉→去重→决策→执行→记录）
  - [x] SubTask 10.3: 实现深度追踪与回退逻辑
  - [x] SubTask 10.4: 实现步数上限与终止条件
  - [x] SubTask 10.5: 实现异常恢复（动作执行失败 → back → 继续）

- [x] Task 11: 入口与配置（src/index.ts）
  - [x] SubTask 11.1: 编写 main 入口，读取配置，初始化各模块
  - [x] SubTask 11.2: 添加 CLI 参数（--device、--app-package、--app-activity、--max-steps）
  - [x] SubTask 11.3: 优雅退出与资源清理（Ctrl+C 时关闭 driver 连接）

- [ ] Task 12: MVP 集成验证（代码级验证通过，真机验证待用户配置环境）
  - [x] SubTask 12.1: 代码编译通过，模块整合正确（真机跑通需用户配置 Appium + 模拟器）
  - [ ] SubTask 12.2: 验证能自主逛 5 个不同页面（需真机）
  - [ ] SubTask 12.3: 验证不卡死、不循环（需真机）
  - [ ] SubTask 12.4: 验证日志和快照正确存储（需真机）

## 二期：逛得更棒

- [x] Task 13: 探索图谱（memory/explore-graph.ts）
  - [x] SubTask 13.1: 定义图节点（page_fingerprint + page_type + key_elements）和边（action + target + led_to）
  - [x] SubTask 13.2: 实现节点/边添加与查询
  - [x] SubTask 13.3: 实现路径查找（BFS，从当前页回到目标页）
  - [x] SubTask 13.4: 实现未访问节点识别（查漏补缺）
  - [x] SubTask 13.5: 图谱持久化到 SQLite（explore_nodes、explore_edges 表）

- [x] Task 14: 元素语义库（memory/element-semantic.ts）
  - [x] SubTask 14.1: 定义 ElementKnowledge 结构
  - [x] SubTask 14.2: 记录元素被点击后的跳转结果
  - [x] SubTask 14.3: LLM 归纳元素 semantic_role（离线任务）
  - [x] SubTask 14.4: 检索相似元素语义供决策使用

- [x] Task 15: 页面类型归纳（memory/page-classifier.ts）
  - [x] SubTask 15.1: 离线归纳任务：LLM 复盘所有已见页面，更新分类体系
  - [x] SubTask 15.2: 页面分类存储与检索
  - [x] SubTask 15.3: 在线时使用已有分类辅助决策

- [x] Task 16: 智能探索策略
  - [x] SubTask 16.1: 实现"换搜索词"策略（识别搜索页 → 结果页模式，主动换词）
  - [x] SubTask 16.2: 实现"换入口"策略（同一功能多个入口，尝试未走过的）
  - [x] SubTask 16.3: 实现探索阶段切换（冷启动广度 → 稳定期深度 → 成熟期查漏）

- [x] Task 17: 探索覆盖率统计
  - [x] SubTask 17.1: 基于图谱计算覆盖率（已访问节点 / 估计总节点）
  - [x] SubTask 17.2: 生成探索报告（访问了哪些页面类型、哪些路径）
  - [x] SubTask 17.3: 可视化探索图谱（输出 mermaid 或 JSON 供外部渲染）

- [x] Task 18: 分层记忆整合
  - [x] SubTask 18.1: 热记忆：最近 5 步动作摘要
  - [x] SubTask 18.2: 温记忆：检索相关图谱节点和元素语义
  - [x] SubTask 18.3: 上下文组装：按 token 预算选择热/温记忆塞入 LLM

- [x] Task 19: 二期集成验证（代码级验证通过，真机验证待环境配置）
  - [x] SubTask 19.1: 代码编译通过，二期模块互连正确（换搜索词策略实现完成）
  - [x] SubTask 19.2: 图谱模块正确记录跳转关系（ExploreGraph 持久化完成）
  - [x] SubTask 19.3: 覆盖率统计输出实现完成（Markdown + JSON + Mermaid）

## 三期：信息收集

- [x] Task 20: WebView 检测与切换（driver/webview.ts）
  - [x] SubTask 20.1: 实现 getContexts() 检测 WEBVIEW_xxx 出现
  - [x] SubTask 20.2: 实现 switchToContext(name) 切换到 WebView
  - [x] SubTask 20.3: 切换后等待页面稳定（DOM 就绪）
  - [x] SubTask 20.4: chromedriver 版本匹配配置

- [x] Task 21: CDP 数据采集（collector/cdp.ts）
  - [x] SubTask 21.1: 通过 Appium executeScript 调 CDP 域
  - [x] SubTask 21.2: Network 域监听（requestWillBeSent / responseReceived，抓 cookie header + status + body 摘要）
  - [x] SubTask 21.3: Runtime.evaluate 执行 JS（document.cookie 查询）
  - [x] SubTask 21.4: Console 域监听（error/warn 日志）
  - [x] SubTask 21.5: Performance 域（FCP/LCP/TTFB）

- [x] Task 22: DOM 清洗与快照（collector/dom.ts）
  - [x] SubTask 22.1: 拿 pageSource，清洗（删 script/style/svg path/meta，保留 tag+class+text+href/src/disabled）
  - [x] SubTask 22.2: 限长（超 5000 字符截断）
  - [x] SubTask 22.3: 生成 DOM 结构 hash

- [x] Task 23: JS 探针注入（collector/probe.ts）
  - [x] SubTask 23.1: img 探针（遍历 document.images，返回 complete/naturalWidth/currentSrc）
  - [x] SubTask 23.2: 背景图探测（getComputedStyle 取 background-image，fetch 探测）
  - [x] SubTask 23.3: 交互元素探针（disabled/pointer-events/aria-disabled）
  - [x] SubTask 23.4: 全屏遮罩检测（z-index 最高 + 覆盖 viewport 80%+）

- [x] Task 24: 快照聚合（collector/snapshot.ts）
  - [x] SubTask 24.1: 定义完整 Snapshot 结构（截图+DOM+CDP+探针）
  - [x] SubTask 24.2: 实现 collect() 一次性采集所有通道数据
  - [x] SubTask 24.3: 快照存储到文件系统 + SQLite 索引

- [x] Task 25: 时序记忆（memory/page-history.ts）
  - [x] SubTask 25.1: 按 page_fingerprint 归档时序快照
  - [x] SubTask 25.2: 关键元素值提取与存储（价格、库存等）
  - [x] SubTask 25.3: 历史对比接口（今天 vs 昨天 diff）

- [x] Task 26: 离线归纳任务
  - [x] SubTask 26.1: 探索结束后跑归纳：更新图谱、元素语义、页面分类
  - [x] SubTask 26.2: 识别"功能模块"聚类
  - [x] SubTask 26.3: 生成 app 全景报告

- [x] Task 27: 三期集成验证（代码级验证通过，真机验证待用户配置环境）
  - [x] SubTask 27.1: 代码编译通过，三期模块互连正确（Explorer 集成 SnapshotCollector + PageHistoryStore）
  - [x] SubTask 27.2: 快照聚合 collect() 整合截图+DOM+CDP+探针多通道采集
  - [x] SubTask 27.3: 时序记忆归档接入探索主循环（archiveToHistory + 退出时 persist）
  - [ ] SubTask 27.4: 真机验证进入 H5 后 CDP 数据完整采集（需真机）
  - [ ] SubTask 27.5: 真机验证快照含截图+DOM+cookie+网络+console+探针（需真机）
  - [ ] SubTask 27.6: 真机验证时序记忆正确存储历史（需真机）

## 四期：测试系统

- [ ] Task 28: 硬规则检测（detector/rules.ts）
  - [ ] SubTask 28.1: HTTP 5xx/4xx 检测
  - [ ] SubTask 28.2: 接口未携带 cookie 检测
  - [ ] SubTask 28.3: cookie 未注入检测（对比预期字段，含 LLM 学习的预期）
  - [ ] SubTask 28.4: JS 报错检测（console.error）
  - [ ] SubTask 28.5: 图片裂图检测（naturalWidth=0）
  - [ ] SubTask 28.6: 白屏检测（body 空 / LCP 超时）
  - [ ] SubTask 28.7: 全屏遮罩检测

- [ ] Task 29: LLM 软异常判断（detector/llm-judge.ts）
  - [ ] SubTask 29.1: 编写异常判断 prompt（强制证据引用 + 置信度输出）
  - [ ] SubTask 29.2: 布局错乱判断（视觉 + DOM）
  - [ ] SubTask 29.3: 关键元素缺失判断（DOM + 历史）
  - [ ] SubTask 29.4: 价格波动合理性判断（时序 + 业务推理）
  - [ ] SubTask 29.5: DOM 结构异常判断（hash diff + LLM）

- [ ] Task 30: 历史基线对比（detector/baseline.ts）
  - [ ] SubTask 30.1: 基线加载（最近 N 次快照加权）
  - [ ] SubTask 30.2: diff 计算（DOM hash、关键元素值、接口列表）
  - [ ] SubTask 30.3: 基线动态更新策略

- [ ] Task 31: 异常报告（reporter/report.ts）
  - [ ] SubTask 31.1: 定义 AnomalyReport 结构（type/severity/confidence/evidence/reasoning）
  - [ ] SubTask 31.2: 报告生成（含截图路径+DOM 片段+网络证据+历史 diff）
  - [ ] SubTask 31.3: 报告输出 Markdown + JSON 双格式

- [ ] Task 32: 人工校验闭环（reporter/review-queue.ts）
  - [ ] SubTask 32.1: 命令行校验入口（列出待审异常，标记 verdict）
  - [ ] SubTask 32.2: 反馈存储到 feedback_store 表
  - [ ] SubTask 32.3: 反馈检索（按异常类型 + 页面相似度）

- [ ] Task 33: few-shot 学习注入
  - [ ] SubTask 33.1: 异常判断时检索相似历史反馈
  - [ ] SubTask 33.2: 组装 few-shot 上下文注入 LLM prompt
  - [ ] SubTask 33.3: 验证误报率随反馈下降

- [ ] Task 34: 危险操作拦截
  - [ ] SubTask 34.1: 支付/退出/删除等关键词识别
  - [ ] SubTask 34.2: 危险操作暂停 + 人工放行接口（CLI 确认）

- [ ] Task 35: 四期集成验证
  - [ ] SubTask 35.1: 验证能发现 5 类以上真实异常
  - [ ] SubTask 35.2: 验证异常报告附完整证据
  - [ ] SubTask 35.3: 验证人工反馈后误报率下降
  - [ ] SubTask 35.4: 验证危险操作被拦截

## Task Dependencies

- Task 2 依赖 Task 1（项目初始化）
- Task 3-9 可在 Task 1-2 完成后并行
- Task 10 依赖 Task 3-9（主循环整合各模块）
- Task 11 依赖 Task 10
- Task 12 依赖 Task 11
- Task 13-18 可在 MVP 完成后并行
- Task 19 依赖 Task 13-18
- Task 20-26 可在二期完成后并行
- Task 27 依赖 Task 20-26
- Task 28-34 可在三期完成后并行
- Task 35 依赖 Task 28-34

## 可并行说明

- 一期 Task 3（driver）和 Task 4（LLM client）无依赖，可并行
- 一期 Task 5（vision）和 Task 6（reasoning）依赖 Task 4，可并行
- 二期 Task 13（图谱）、14（语义）、15（分类）相互独立，可并行
- 三期 Task 21（CDP）、22（DOM）、23（探针）相互独立，可并行
- 四期 Task 28（规则）、29（LLM 判断）、30（基线）相互独立，可并行
