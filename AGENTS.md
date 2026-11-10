# AGENTS.md — AI 编码助手施工须知

> **本文件是唯一入口。** 任何 AI 助手（Claude / Codex / Cursor / JoyCode / Copilot）在本仓库动手前必须先读完本文件。
>
> **效力**：与 docs/ 冲突时以 docs/ 为准；与本文件的硬规则冲突时，**以本文件为准**——本文件是闸门，不是建议。

---

## 0. 一句话

把 App 内 H5 页面测明白：**定点驱动、证据可查、AI 只出现在 3 个笼子里。**

---

## 1. 动手前必读（按顺序，不许跳）

| 顺序 | 文件 | 为什么 |
|---|---|---|
| 1 | docs/README.md | 术语表，先统一黑话 |
| 2 | docs/03-期望能力与边界.md | 明确**不做什么**（比做什么更重要） |
| 3 | docs/04-架构设计.md | 11 个包 + 四条承重墙 |
| 4 | docs/07-施工准则.md | 写代码的硬规则 + 正反例 |
| 5 | docs/10-鸿蒙工具速查.md | 要碰设备命令时必读，注意可信度标记 |

**没读完不许写代码。** 读不懂就问，不要猜。

> **要生成"施工指令"（投喂给新对话的那种）时**，用 `.joycode/skills/app-agent-command/SKILL.md`。
> 它只负责把阶段翻译成自包含指令，规则仍以本文件为准。

---

## 2. 十条硬规则（违反即回滚，不讨论）

| # | 规则 | 机器检查 |
|---|---|---|
| R1 | 包之间只能按 docs/04 §4.1 的矩阵单向依赖 | ARCH-01 |
| R2 | 单包 ≤ 3000 行，单文件 ≤ 1500 行，各包合计 ≤ 15000 行 | ARCH-02 / 06 |
| R3 | **一切随环境变化的值只能来自 .env 或脚手架，不许写进代码** | ARCH-03 |
| R4 | 只有 config 区能读 process.env | ARCH-03 |
| R5 | 禁止直接 console.*，统一走 logger | ARCH-04 |
| R6 | 禁止 any / as any / as unknown as / @ts-ignore | ARCH-05 |
| R7 | 存量区（`src/` 下不属于包目录的 `.ts`）**只许减少，不许新增** | ARCH-07 |
| R8 | judge 不碰 device；plan 不碰 device；device 不懂业务 | ARCH-01 |
| R9 | 新增能力必须先改 docs 再改代码 | 人工评审 |
| R10 | 一次只推进一个阶段，每个阶段有硬性退出条件 | 人工评审 |

---

## 3. 配置规则（R3 / R4 详解）

这是最容易被 AI 破坏的一条，单独展开。

### 3.1 什么算「配置」

**只要满足任一条，就必须外置：**

- 换一台设备 / 换一个环境会变（设备序列号、包名、Ability、URI、host、端口）
- 换一个人用会变（API Key、模型名、账号）
- 调参可能变（超时、步数上限、重试次数、并发度、路径根）
- 换业务会变（bundleName、页面路径、断言阈值）

### 3.2 允许的三个来源（只有这三个）

| 来源 | 用在哪 | 例子 |
|---|---|---|
| `.env` | 运行时行为 | APP_BUNDLE_NAME、VISION_MODEL_NAME |
| 脚手架 / CLI 参数 | 一次性初始化 | `npm run init -- --bundle com.x.y` |
| `src/config/` 的默认值表 | **只允许与业务无关的技术默认值**，且必须注释说明为什么可以默认 | `DEFAULT_TIMEOUT_MS = 10000` |

### 3.3 绝对禁止

```ts
// 全部违规
const url = 'http://localhost:4723';
const bundle = 'com.thestore.main';
const serial = '2HZ0224A23008043';
const port = 4723;
const shot = '/data/local/tmp/shot.png';   // 除 src/device/ 内的具名常量
const key = 'sk-xxxxxxxx';
const model = 'deepseek-chat';
```

### 3.4 正确写法

```ts
// src/config/src/schema.ts —— 唯一读 env 的地方
export interface AppConfig {
  device: { serial?: string };
  app: { bundleName: string; ability?: string; uri?: string };
  vision: { baseUrl: string; model: string; apiKey: string };
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  // 缺必填项 -> 立刻抛错，打印「缺哪个 + 去哪配」
}
```

```ts
// 其他任何包：只接收已校验的配置对象，不自己读 env
import type { AppConfig } from '@agent/contracts';
export function launch(cfg: AppConfig) { /* 用 cfg.app.bundleName */ }
```

### 3.5 三条附加要求

1. **启动时一次性校验**，缺必填项立即退出并打印「缺哪个 + 去哪个文件配」。**不允许**跑到一半才炸。
2. **新增配置项必须同时改三处**：`.env.example`、`docs/05 §3.4`、`src/config` 的 schema。少一处算未完成。
3. **配置项只增不改语义**。要改语义就新增一个名字，旧名标 deprecated。

---

## 4. 提交前必须跑（缺一不可）

```bash
npm run verify     # = build + lint + check:arch
```

单独跑也行：

```bash
npm run build      # tsc strict，必须 0 error
npm run lint       # eslint，必须 0 error
npm run check:arch # 架构守卫，必须「全部通过」
```

**没跑过就不许说「完成」。** 报告里必须贴出实际输出，不许写「应该没问题」。

---

## 5. 违规了怎么办

| 情况 | 做法 |
|---|---|
| 规则确实不合理 | 先改 docs/07 + 改 scripts/check-arch.mjs，**再**改代码。不许先绕过 |
| 临时想跳过 | 不许。没有 --no-verify，没有 eslint-disable 逃逸 |
| 存量代码违规 | 存量区不检查内容规则（它要被删），但**不许往里加文件** |
| 检查器误报 | 修检查器，并在 docs/07 记录为什么 |

---

## 6. 明确不许做的事（防跑偏清单）

1. 不许「顺手」重构没被要求的代码。
2. 不许新增依赖，除非写进 docs/09 并得到确认。
3. 不许新建文档。文档数量固定为 docs/README + 01~10，新增必须删一个旧的。**例外**：`data/states/*.json` 是机器可读的**知识库**（数据态 → 构造方式，见 docs/05 §3.5），不是文档；它只能由代码写（`demo:state` 登记 / `demo:run` 回写 `verifiedAt`），不许写成散文。
4. 不许把 AI 塞进新的位置。AI 只在 `perception`（看图）、`target`（出题）、`judge`（模糊判卷）**三处常驻**，外加 `explore`→`plan` **一处仅探索路径**（定点路径必须确定性，见 docs/04 §七与 docs/05 §3.7）。
5. 不许在 `device` 包里出现业务词汇（购物车、商品、订单……）。
6. 不许为了「跑通」而放宽断言或吞掉错误。
7. 不许提交 `.env`、密钥、截图、`data/`。
8. 不许一次改超过一个阶段的范围。
9. 不许在没跑 `npm run verify` 的情况下声称完成。
10. 不许把「计划」写成「已完成」。

---

## 7. 报告格式（每次交付必须包含）

1. **做了什么**（一句话）
2. **改了哪些文件**（列表）
3. **验证结果**（贴 `npm run verify` 的真实输出）
4. **没做什么 / 未验证的部分**（诚实列出）
5. **下一步建议**（可选）

---

## 8. 变更记录

| 日期 | 变更 |
|---|---|
| 2026-11-06 | 初版：十条硬规则 + 配置规则 + 机器闸门 |
| 2026-11-10 | §6.3 增加例外：`data/states/*.json` 属机器可读知识库，不受「文档数量固定」限制（只能由代码写） |
