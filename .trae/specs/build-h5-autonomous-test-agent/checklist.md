# Checklist

## 一期 MVP 验证点

### 项目基础
- [x] package.json 含所有必要依赖（webdriverio、openai、better-sqlite3、dotenv、pino）
- [x] tsconfig.json 配置正确（target ES2022、module NodeNext、strict true）
- [x] .env.example 含所有配置项示例
- [x] 目录结构符合 spec（driver/llm/memory/storage/collector）

### 设备控制层
- [x] 能连接 Appium 服务器并初始化 webdriverio session（代码实现，tsc 通过）
- [x] 能启动指定 app（appPackage + appActivity）
- [x] 能截图并返回 Buffer
- [x] 能点击指定坐标
- [x] 能滑动（上/下/左/右）
- [x] 能返回上一页（back）
- [x] 能获取当前 app 信息（package + activity）
- [x] 错误处理：截图失败/点击超时有重试

### LLM 客户端
- [x] 支持配置 base_url / model / api_key（OpenAI 兼容协议）
- [x] chatWithImage 能传图片 base64 调用视觉模型
- [x] chat 能调用 DeepSeek 文本接口
- [x] JSON 输出能强制解析，解析失败有容错
- [x] API 超时/限流有错误处理

### 视觉模型页面理解
- [x] prompt 要求输出 page_type / elements / visible_text 结构化 JSON
- [x] elements 含 bbox 坐标（x, y, w, h）
- [x] bbox 坐标在屏幕范围内（validateBbox + filterValidElements）
- [ ] 传入真实 app 截图能返回合理页面描述（需真机验证）

### DeepSeek 探索决策
- [x] prompt 含好奇心四维度评分（novelty/info_gain/business/risk）
- [x] 能生成候选动作列表（tap/swipe/back）
- [x] 危险动作（支付/退出/删除）risk 分数升高（applyRiskPenalty）
- [x] 返回结构化 Decision（action + reasoning + scores）

### 状态去重
- [x] 能生成页面状态指纹（page_type + visible_text hash + elements count）
- [x] 已访问状态能识别并触发回退
- [x] 连续 3 次重复强制 back

### 探索主循环
- [x] 主循环按 截图→视觉→去重→决策→执行→记录 流转
- [x] 深度追踪正确（tap 深度+1，back 深度-1）
- [x] 步数上限生效（默认 50，可配置）
- [x] 动作执行失败有恢复机制（back 后继续）
- [x] Ctrl+C 能优雅退出并清理资源

### 存储与日志
- [x] SQLite 表创建成功（snapshots、explore_log）
- [x] 截图存到文件系统，路径入库
- [x] 动作日志含 step/snapshot_id/action/reasoning/timestamp
- [x] 日志按 step 输出结构化信息

### MVP 集成验证
- [ ] 模拟器上完整跑通探索循环（需用户配置 Appium + 模拟器 + LLM API Key）
- [ ] 自主逛 5 个不同页面（需真机）
- [ ] 不卡死、不循环（需真机）
- [ ] 日志和快照正确存储（需真机）

## 二期验证点

### 探索图谱
- [ ] 图节点含 page_fingerprint + page_type + key_elements
- [ ] 图边含 action + target + led_to_page
- [ ] BFS 路径查找能规划回到目标页
- [ ] 能识别未访问节点
- [ ] 图谱持久化到 SQLite

### 元素语义库
- [ ] 记录元素点击后的跳转结果
- [ ] LLM 离线归纳 semantic_role
- [ ] 决策时能检索相似元素语义

### 页面分类
- [ ] 离线归纳任务能更新分类体系
- [ ] 分类不预设，LLM 自主归纳
- [ ] 在线决策时使用已有分类

### 智能探索策略
- [ ] 换搜索词：识别搜索页→结果页模式，主动换词探索新页
- [ ] 换入口：同一功能多入口，尝试未走过的
- [ ] 探索阶段切换：冷启动广度→稳定深度→成熟查漏

### 覆盖率统计
- [ ] 覆盖率计算（已访问/估计总节点）
- [ ] 探索报告输出
- [ ] 图谱可视化（mermaid 或 JSON）

### 分层记忆
- [ ] 热记忆：最近 5 步动作摘要
- [ ] 温记忆：检索图谱/语义塞入上下文
- [ ] token 预算控制（不超限）

## 三期验证点

### WebView 切换
- [x] 能检测 WEBVIEW_xxx context 出现（代码实现，tsc 通过）
- [x] 能切换到 WebView context（代码实现，tsc 通过）
- [x] 切换后等待 DOM 就绪（代码实现，tsc 通过）
- [x] chromedriver 版本匹配（配置项就绪，需真机验证）

### CDP 数据采集
- [x] Network 域：抓到请求的 Cookie header（代码实现，tsc 通过）
- [x] Network 域：抓到响应 status + body 摘要（代码实现，tsc 通过）
- [x] Runtime.evaluate：拿到 document.cookie（代码实现，tsc 通过）
- [x] Console 域：抓到 error/warn 日志（代码实现，tsc 通过）
- [x] Performance 域：拿到 FCP/LCP/TTFB（代码实现，tsc 通过）

### DOM 清洗
- [x] 清洗后 DOM 删除 script/style/svg path/meta（代码实现，tsc 通过）
- [x] 保留 tag+class+text+href/src/disabled（代码实现，tsc 通过）
- [x] 限长 5000 字符（代码实现，tsc 通过）
- [x] 生成 DOM 结构 hash（代码实现，tsc 通过）

### JS 探针
- [x] img 探针：返回 complete/naturalWidth/currentSrc（代码实现，tsc 通过）
- [x] 背景图探测：fetch 验证可访问（代码实现，tsc 通过）
- [x] 交互元素探针：disabled/pointer-events/aria-disabled（代码实现，tsc 通过）
- [x] 全屏遮罩检测：z-index 最高 + 覆盖 80%+（代码实现，tsc 通过）

### 快照聚合
- [x] Snapshot 含截图+DOM+CDP+探针完整数据（FullSnapshot 结构定义完成）
- [x] 一次 collect() 采集所有通道（SnapshotCollector.collect 实现）
- [x] 快照存文件系统 + SQLite 索引（save() 方法 + Explorer 集成完成）

### 时序记忆
- [x] 按 page_fingerprint 归档时序快照（PageHistoryStore.addSnapshot）
- [x] 关键元素值提取存储（extractKeyValues 正则提取价格/库存/销量）
- [x] 历史对比 diff 接口可用（diff / diffWithLast 方法实现）
- [x] 接入探索主循环（Explorer.archiveToHistory + 退出时 persist）

### 离线归纳
- [x] 探索后跑归纳更新图谱/语义/分类（OfflineInductor.runInduction）
- [x] 识别功能模块聚类（identifyFunctionalModules）
- [x] 生成 app 全景报告（generatePanoramaReport）

### 三期集成
- [x] tsc 编译通过（三期模块互连正确）
- [x] ESLint 通过（代码规范检查）
- [x] Explorer 集成 SnapshotCollector（多通道采集替代 MVP 手动快照）
- [x] Explorer 集成 PageHistoryStore（时序记忆归档）
- [x] index.ts 组装三期模块（WebViewController/DomCleaner/JsProbe/CdpCollector/SnapshotCollector/PageHistoryStore）
- [x] 退出时持久化时序记忆到 SQLite（cleanup 中 pageHistoryStore.persist）
- [ ] 真机验证进入 H5 后 CDP 数据完整采集（需真机）
- [ ] 真机验证快照含截图+DOM+cookie+网络+console+探针（需真机）
- [ ] 真机验证时序记忆正确存储历史（需真机）

## 四期验证点

### 硬规则检测
- [ ] HTTP 5xx/4xx 被检测
- [ ] 接口未携带 cookie 被检测
- [ ] cookie 未注入被检测（含 LLM 学习的预期）
- [ ] JS 报错被检测
- [ ] 图片裂图被检测（naturalWidth=0）
- [ ] 白屏被检测
- [ ] 全屏遮罩被检测

### LLM 软异常判断
- [ ] prompt 强制证据引用 + 置信度输出
- [ ] 布局错乱能判断
- [ ] 关键元素缺失能判断
- [ ] 价格波动合理性能判断
- [ ] DOM 结构异常能判断

### 历史基线
- [ ] 基线加载（最近 N 次加权）
- [ ] diff 计算正确（DOM hash/关键元素值/接口列表）
- [ ] 基线动态更新

### 异常报告
- [ ] AnomalyReport 含 type/severity/confidence/evidence/reasoning
- [ ] 报告附截图+DOM+网络证据+历史 diff
- [ ] 输出 Markdown + JSON 双格式

### 人工校验
- [ ] CLI 能列出待审异常
- [ ] 能标记 verdict（真异常/误报/业务变更）
- [ ] 反馈存入 feedback_store
- [ ] 反馈检索按类型+页面相似度

### few-shot 学习
- [ ] 异常判断时检索相似历史反馈
- [ ] few-shot 上下文注入 LLM prompt
- [ ] 误报率随反馈下降

### 危险操作
- [ ] 支付/退出/删除关键词识别
- [ ] 危险操作暂停等待人工放行

### 四期集成
- [ ] 能发现 5 类以上真实异常
- [ ] 异常报告附完整证据
- [ ] 人工反馈后误报率下降
- [ ] 危险操作被拦截

## 全局非功能验证点

- [x] 所有配置通过 .env 注入，无硬编码密钥
- [x] 日志结构化，含 step 编号便于追踪（pino 结构化日志）
- [x] 错误处理覆盖：LLM 失败、设备断连、JSON 解析失败
- [x] 资源清理：退出时关闭 driver 连接、关闭 SQLite（SIGINT/SIGTERM 监听）
- [x] 代码无 secrets 提交（.gitignore 含 .env）
- [x] 截图不存 /sdcard/（截图存本地 data/ 目录）
- [ ] input text 转义（防 shell 注入）（MVP 阶段 input 动作未实现，三期补）
