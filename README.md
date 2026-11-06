# H5 自主测试 Agent

> 基于 Appium + 多模态 LLM 的 App 内 H5 页面自主探索与信息收集 Agent。
> 无需测试用例，由 AI 驱动自主发现、探索、检测页面问题。

## 核心特性

- **完全拟人**：无需任何测试用例，Agent 自主决策"下一步点什么"
- **多模态理解**：视觉模型（Qwen-VL-Max / GPT-4o）理解页面 + DeepSeek 推理决策
- **好奇心驱动探索**：四维度评分（novelty / info_gain / business / risk）选择最有价值的动作
- **多通道数据采集**：截图 + DOM + CDP（Network/Console/Performance）+ JS 探针
- **时序记忆**：按页面指纹归档历史快照，支持"今天 vs 昨天"对比
- **离线归纳**：探索后自动归纳页面分类、元素语义、功能模块聚类
- **危险操作拦截**：支付 / 退出 / 删除等关键词识别后暂停等待人工放行

## 架构

```mermaid
flowchart TB
    subgraph 感知层
        A[Appium 设备控制] --> B[视觉模型页面理解]
        A --> C[WebView 切换]
        C --> D[DOM 清洗]
        C --> E[CDP 数据采集]
        C --> F[JS 探针]
    end

    subgraph 决策层
        B --> G[状态指纹去重]
        G --> H[DeepSeek 探索决策]
        H --> I[危险动作降权]
    end

    subgraph 执行层
        I --> J[执行动作]
        J --> A
    end

    subgraph 记忆层
        K[探索图谱] --> H
        L[元素语义库] --> H
        M[页面分类] --> H
        N[时序记忆] --> H
    end

    subgraph 存储层
        O[SQLite 索引]
        P[文件系统快照]
    end

    B --> O
    D --> P
    E --> P
    F --> P
    N --> O
```

## 技术栈

| 层级 | 技术 | 说明 |
|------|------|------|
| 设备控制 | Appium + WebDriverIO v9 | Android/iOS 自动化 |
| 视觉模型 | Qwen-VL-Max / GPT-4o | OpenAI 兼容协议 |
| 推理决策 | DeepSeek-Chat | 好奇心驱动探索 |
| 数据采集 | CDP（Chrome DevTools Protocol）| WebView 内网络/控制台/性能 |
| 持久化 | better-sqlite3 + 文件系统 | 快照索引 + 截图/DOM/CDP JSON |
| 日志 | pino | 结构化日志，按 step 追踪 |
| 语言 | TypeScript ES2022 + NodeNext | 严格模式 |

## 目录结构

```
src/
├── driver/                  # 设备控制层
│   ├── appium.ts            # Appium 驱动封装
│   └── webview.ts           # WebView 检测与切换
├── llm/                     # LLM 客户端
│   ├── client.ts            # OpenAI 兼容客户端
│   ├── vision.ts            # 视觉模型页面理解
│   ├── reasoning.ts         # DeepSeek 探索决策
│   └── prompts.ts           # Prompt 模板
├── collector/               # 数据采集层（三期）
│   ├── cdp.ts               # CDP 数据采集
│   ├── dom.ts               # DOM 清洗与 hash
│   ├── probe.ts             # JS 探针（img/背景图/交互/遮罩）
│   └── snapshot.ts          # 快照聚合（多通道一次性采集）
├── memory/                  # 记忆层
│   ├── state-store.ts       # 状态指纹去重
│   ├── history.ts           # 动作历史
│   ├── explore-graph.ts     # 探索图谱（BFS 路径规划）
│   ├── element-semantic.ts  # 元素语义库
│   ├── page-classifier.ts   # 页面类型归纳
│   ├── explore-strategy.ts  # 智能探索策略
│   ├── memory-context.ts    # 分层记忆整合
│   ├── page-history.ts      # 时序记忆（关键元素值对比）
│   ├── coverage-stats.ts    # 覆盖率统计
│   └── offline-inductor.ts  # 离线归纳（功能模块聚类）
├── storage/                 # 存储层
│   ├── sqlite.ts            # SQLite 持久化
│   └── filesystem.ts        # 文件系统存储
├── explorer.ts              # 探索主循环
├── index.ts                 # 入口与 CLI
├── config.ts                # 配置（.env 注入）
├── types.ts                 # 核心类型定义
└── logger.ts                # 日志配置
```

## 快速开始

### 1. 环境准备

- Node.js ≥ 18
- Appium Server（`npm install -g appium`）
- Android 模拟器或真机（开启 USB 调试）
- LLM API Key（视觉模型 + DeepSeek）

### 2. 安装依赖

```bash
npm install
```

### 3. 配置环境变量

```bash
cp .env.example .env
```

编辑 `.env` 填入实际配置：

```dotenv
# Appium
APPIUM_SERVER_URL=http://localhost:4723
DEVICE_NAME=emulator-5554
APP_PACKAGE=com.example.app
APP_ACTIVITY=com.example.app.MainActivity

# 视觉模型（OpenAI 兼容协议）
VISION_MODEL_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
VISION_MODEL_NAME=qwen-vl-max
VISION_MODEL_API_KEY=sk-your-key

# DeepSeek（OpenAI 兼容协议）
REASONING_MODEL_BASE_URL=https://api.deepseek.com/v1
REASONING_MODEL_NAME=deepseek-chat
REASONING_MODEL_API_KEY=sk-your-key

# 探索参数
MAX_STEPS=50
MAX_DEPTH=5
```

### 4. 启动 Appium

```bash
appium
```

### 5. 运行 Agent

```bash
# 开发模式（tsx 直接运行）
npm run dev

# 或覆盖 CLI 参数
npm run dev -- --device emulator-5554 --max-steps 100
```

### CLI 参数

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `--device <serial>` | 设备序列号（覆盖 DEVICE_NAME），即 `adb devices` 的 serial | .env / 自动发现 |
| `--app-package <pkg>` | App 包名 | .env |
| `--app-activity <act>` | 启动 Activity | .env |
| `--max-steps <n>` | 最大探索步数 | 50 |
| `--max-depth <n>` | 最大探索深度 | 5 |
| `--list-devices` | 仅列出 adb 可见设备后退出 | - |

### 设备发现

`DEVICE_NAME` 留空时自动通过 `adb devices -l` 发现设备：0 台报错并给出提示、
1 台自动选中、多台交互式选择（非 TTY 环境需用 `--device` 指定）。

设备序列号会作为 `appium:udid` 传给 Appium —— UiAutomator2 实际按 `udid`
选择设备，`deviceName` 只用于满足 W3C 能力校验。

> 前置：Appium 3.x 需先安装驱动 `appium driver install uiautomator2`，
> 否则建会话会报 `Could not find a driver for automationName 'UiAutomator2'`。

## 数据产物

运行后生成 `data/` 目录：

```
data/
├── explore.db                          # SQLite 索引库
└── snapshots/
    └── step_000/
        ├── screenshot.png              # 截图
        ├── snapshot.json               # 完整快照（含视觉描述+DOM+CDP+探针）
        ├── dom.html                    # 清洗后 DOM
        ├── cdp.json                    # CDP 数据（网络/控制台/性能/Cookie）
        └── probe.json                  # JS 探针结果（图片/交互/遮罩）
```

## 开发进度

基于四期迭代路线图，当前完成一至三期：

| 阶段 | 主题 | 状态 | 说明 |
|------|------|------|------|
| 一期 | MVP 能逛的 Agent | ✅ 代码完成 | Appium + 视觉 + 决策 + 主循环 |
| 二期 | 逛得更棒 | ✅ 代码完成 | 图谱 + 语义 + 分类 + 智能策略 |
| 三期 | 信息收集 | ✅ 代码完成 | CDP + DOM + 探针 + 时序记忆 |
| 四期 | 测试系统 | 🚧 待开发 | 规则检测 + LLM 判断 + 异常报告 + 人工校验 |

> 真机验证待用户配置 Appium + 模拟器 + LLM API Key 环境。

## 开发命令

```bash
npm run dev      # 开发模式运行（tsx）
npm run build    # 编译到 dist/
npm run lint     # ESLint 检查
npm run format   # Prettier 格式化
```

## 配置说明

所有配置通过 `.env` 注入，无硬编码密钥。详见 [.env.example](.env.example)。

**视觉模型选择建议**：
- `qwen-vl-max`：国内可用，视觉理解能力强（推荐）
- `gpt-4o`：视觉理解最佳，需海外网络
- `glm-4v`：智谱出品，国内可用

**推理模型选择建议**：
- `deepseek-chat`：性价比高，推理能力强（推荐）
- `gpt-4o-mini`：备选

## 许可证

MIT
