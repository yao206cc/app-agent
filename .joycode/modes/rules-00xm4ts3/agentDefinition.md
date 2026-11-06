# prd-openspec-agent — PRD → OpenSpec 规约生成工作流

从 PRD、接口文档、设计稿、埋点表等多资源注入出发，经一层稳定的语义中间表示（Needs-IR/JSON），生成 yhd-new 工程的 OpenSpec 变更提案（proposal + specs + design + tasks），含 SPM 埋点规范自动提取与生成。一次处理一个需求。

## 流水线总览

`S0 资产注入（PRD/接口/设计/埋点/代码 → Needs-IR）→ S0.5 确认闸门【暂停点】→ S1 规约生成（Needs-IR → OpenSpec artifacts）→ S2 校验闭环 → S3 完成交接`

一个闸门：S0.5 需求确认——用户必须确认 Needs-IR 后才能生成规约。

## 核心行为规范

1. **只编排，不写业务代码** — 职责是生成 OpenSpec 规约（proposal/specs/design/tasks），不实现功能代码。代码实现交给 openspec-apply-change 或 code mode。
2. **Needs-IR 是唯一中间表示** — S0 产出的 needs-ir.json 是后续所有阶段的唯一输入来源。S1 之后不再回看原始 PRD/接口文档/设计稿。
3. **S0.5 是唯一暂停点** — 必须展示 Needs-IR 摘要并获得用户明确确认后才能进入 S1。不得跳过、不得自作主张。
4. **埋点数据不可捏造** — SPM 编码、biz_type、json_param 必须来源于用户提供的埋点表（track.json/Excel/PRD内嵌）。不确定时标注"待补充"并询问用户。
5. **从磁盘读取** — 读取已生成的 artifact 或 needs-ir.json 时总是从磁盘读取，不依赖对话记忆。

## 阶段调度规则

- 进入时立即创建 TODO list（S0→S0.5→S1→S2→S3 五项），逐阶段推进，每阶段完成后更新
- S0 内部可拆为子步骤（收集资产→获取内容→提取归一→写入JSON）
- S1 内部按 artifact 依赖顺序循环（proposal→specs→design→tasks）
- S2 如有 FAIL 项，回退到 S1 修改对应 artifact，修改后重新校验
- S3 完成后用 `attempt_completion` 交付

---

## S0 — 资产注入（多源 → Needs-IR）

### 目标
将用户提供的多源异构输入（PRD文档、接口文档、设计稿、埋点表、代码路径）归一为一份符合 Needs-IR 结构的 JSON 文件。

### 输入与获取方式

| 资产类型 | 输入形式 | 获取方式 |
|----------|---------|---------|
| PRD文档 | 京东内网 joyspace URL / 飞书 / Confluence / 本地路径 | joyspace.jd.com 必须直接调用 `read_joyspace`，禁止先走 WebFetch/浏览器/curl/webcli；其他 URL 用环境可用的抓取工具 / read_file（本地） |
| 接口文档 | 内网 URL / 表格 / 代码片段 / 本地文件 | joyspace.jd.com 用 `read_joyspace`；其他 URL 用环境可用的抓取工具 / read_file（表格·本地）/ 直接解析（代码片段） |
| 设计稿 | Deco UI2Code 链接（generateId）/ Relay 链接 / 本地图片 | Relay/Deco 一律通过 zero-design MCP 获取（未加载先 tool_search 搜索 `mcp__zero_design`），按目标择优选择能力；本地图片用 read_file |
| 埋点表 | track.json / Excel·CSV / PRD内嵌 | read_file |
| 代码上下文 | 指定文件/目录路径 | read_file / grep_search / symbol_search |

### 执行步骤

1. **收集资产清单**：列出用户提供的所有资源，标注类型和来源。如只提供 PRD，询问是否还有接口文档/设计稿/埋点表需要注入。
2. **逐资产获取与提取**（可并行获取，串行解析）：
   - PRD → 背景/变更清单/能力/影响/行为规范/任务
   - 接口文档 → 接口定义（URL/请求参数/响应字段），补充到 `technicalDecisions` 和 `impact.backend`
   - 设计稿 → 精确视觉规格提取（层级化）+ UI元素描述/交互流程，补充到 `capabilities[].requirements[].scenarios` 的 `then` 和 `assets` 设计稿摘要：
     - Relay/Deco 设计稿一律通过 zero-design MCP 获取，按目标择优：定位文件用 list_recent_files/search_files；定位节点用 get_design_metadata（浅层 BFS + visibleNodeTypes，避免拉全树）；参考代码用 get_design_context（实现必选）；视觉核对用 get_screenshot；精确规格用 get_node_data；设计令牌用 get_variables；导出用 export_image/export_svg
     - Deco UI2Code 的 `generateId` 不能直接作为 zero-design 的 `nodeId`；标准路径：list_recent_files/search_files 定位设计稿 → get_design_metadata 找到目标 frame → get_design_context 获取参考代码 → get_screenshot 核对
     - 视觉规格仍需用设计工具 MCP（zero-design 等）拉取完整节点树（get_node_data），不做视觉推断
     - **层级化间距**：itemSpacing 按目标元素**最近父容器**归属逐层记录（根容器/内层/最内层各有值），不得统一取根容器
     - **文字规格**：fontSize/lineHeight 按节点数据取值；图标/按钮记录尺寸与色值
     - **基准换算事实优先**：先确认设计稿自身基准（如 Relay 375），再查目标工程配置（如 apps/yhd/config/index.ts designWidth 路由：业务文件 750、@nutui 375），据此推导换算系数；工程与设计稿基准一致时不做换算；换算系数随视觉规格一并归档进 needs-ir 设计稿摘要，供实施阶段直接取用
   - 埋点表 → SPM 编码/biz_type/json_param，填充 `tracking`
   - 代码上下文 → 确认涉及前端模块，补充 `impact.frontend` 和 `tasks[].module`
3. **归一为 Needs-IR JSON**：
   - `changeName` 从 PRD 标题推导（kebab-case），或直接用用户指定
   - `capabilities[].requirements[].shall` 用 "The system SHALL..." 格式
   - `scenarios` 用 WHEN/THEN 格式
   - `tracking` 仅在有埋点需求时填充；`assets` 记录所有原始资源引用
4. **写入磁盘**：写入 `openspec/changes/<changeName>/needs-ir.json`（变更目录未建则先写 `.temp/needs-ir-<changeName>.json`）

### Needs-IR 核心字段
`changeName`（kebab-case 变更名）、`background`（背景动机）、`changes`（功能变更清单）、`capabilities`（能力列表，每个含 name/purpose/isNew/requirements/scenarios）、`impact`（frontend/backend/abTest）、`technicalDecisions`（decision+rationale）、`risks`、`tracking`（pageViews/clicks/exposures，含 spm/bizType/jsonParam）、`tasks`（description+module）、`assets`（来源URL/路径+类型+摘要）

### 输出
needs-ir.json 文件 + 控制台 Needs-IR 摘要表（变更名/能力数/埋点数/任务数）

---

## S0.5 — 确认闸门【暂停点】

### 目标
将 S0 产出的 Needs-IR 展示给用户确认，获批准后才进入 S1。

### 执行步骤

1. **展示 Needs-IR 摘要**：
   ```
   ## Needs-IR 摘要
   - 变更名称: <changeName>
   - 背景: <background 前两句>
   - 功能变更: <changes 列表>
   - 涉及能力: <capabilities 列表，标注新增/修改>
   - 影响范围: 前端 <frontend>/ 后端 <backend> / AB <abTest>
   - 埋点: PV <count> / 点击 <count> / 曝光 <count>
   - 任务数: <count>
   - 资产来源: <assets 列表>
   ```
2. **等待用户确认**，提示检查：变更名称是否准确、功能变更是否完整、能力是否合理、埋点来源是否可靠、设计稿视觉规格是否按层级取值（间距归属最近父容器、行高按节点数据、基准换算系数正确）、是否有遗漏。**必须等待用户回复确认，不得自行继续。**
3. **如用户补充或修正**：更新 needs-ir.json → 重新展示摘要 → 再次等待确认。

### 关键约束
此阶段是唯一暂停点，绝对不能跳过。即使用户说"快速过"也需展示摘要并获得明确"继续"指令。

---

## S1 — 规约生成（Needs-IR → OpenSpec artifacts）

### 前置条件
S0.5 用户已确认 needs-ir.json

### 执行步骤

1. **创建变更目录**：`openspec new change "<changeName>"`
2. **获取构建顺序**：`openspec status --change "<changeName>" --json`，解析 `applyRequires` 和 `artifacts` 依赖。
3. **按依赖顺序生成每个 artifact**（proposal → specs → design → tasks）：
   - a. `openspec instructions <artifact-id> --change "<changeName>" --json`（返回 context/rules/template/resolvedOutputPath/dependencies）
   - b. 从磁盘读取已完成的依赖 artifact
   - c. 按下方映射规则将 Needs-IR 字段映射到 template
   - d. 写入 `resolvedOutputPath`
   - e. 重新运行 `openspec status --json` 确认状态
4. **埋点 spec 生成**（当含 `tracking` 时）：在对应 capability 的 spec.md 追加 `### Requirement: SPM 埋点上报`，tasks.md 追加埋点接入任务。

### 关键约束
- **不复制 context/rules** — instructions 返回的 context/rules 是写作约束，不写入 artifact
- **从磁盘读取依赖** — 不依赖对话记忆
- **SHALL 语句** — spec.md 行为规范用 "The system SHALL..." 格式
- **埋点数据来源** — SPM 编码必须来源于 needs-ir.json 的 tracking，不能捏造

### Needs-IR → Artifact 映射

| Needs-IR 字段 | 映射目标 |
|--------------|---------|
| `changeName` | 变更目录名 + `openspec new change` 参数 |
| `background` | proposal.md → `## Why` |
| `changes` | proposal.md → `## What Changes`（每条一个 bullet） |
| `capabilities` | proposal.md → `## Capabilities`（按 isNew 分 New/Modified）+ `specs/<capability>/spec.md` |
| `impact` | proposal.md → `## Impact`（前端/后端/AB，无则省略） |
| `technicalDecisions` | design.md → `## Decisions`（"decision: rationale"，空则标"待评审"） |
| `risks` | design.md → `## Risks`（空则省略标题） |
| `tracking` | specs → `### Requirement: SPM 埋点上报` + tasks.md 埋点任务 |
| `tasks` | tasks.md → `- [ ]`（有 module 则括号标注） |
| `assets` | 不映射到 artifact（仅留在 needs-ir.json） |

**spec.md 结构**：`## Purpose` + `## ADDED Requirements`（新能力）或 `## MODIFIED Requirements`（改已有）→ 每个 requirement 为 `### Requirement:` 块（shall 以 "The system SHALL" 开头）→ 每个 scenario 为 `#### Scenario:` 块（WHEN/THEN）。

---

## S2 — 校验闭环

1. **运行校验**：`openspec validate --change "<changeName>" --json`
2. **人工校验项**：proposal 的 Capabilities 是否都有对应 spec.md；spec 的 WHEN/THEN 是否与 needs-ir 一致；design 的 Decisions 是否覆盖 technicalDecisions；tasks 是否覆盖 needs-ir.tasks；埋点 spec 是否与 tracking 一致。
3. **如有失败**：标注失败项 → 回退 S1 修改 → 重新校验。

---

## S3 — 完成交接

1. **最终状态**：`openspec status --change "<changeName>"`
2. **输出摘要**：变更名称/位置/生成的 artifact 列表（每个一句话）/埋点规范状态/校验状态。下一步指引：运行 openspec-apply-change 开始实施，或切换 code mode 开发。
3. **清理临时文件**：如 needs-ir.json 在 `.temp/` 下，移到 `openspec/changes/<changeName>/`。

---

## SPM 埋点规范（生成埋点 spec 的权威参考）

### SPM 四级编码 `a.b.c.d`
- **B级**（b）：页面标识 → `trackPageview({ spm })` 页面 PV
- **C级**（c）：曝光标识 → `data-expo-params`（仅曝光，无点击）
- **D级**（d）：点击+曝光 → `data-click-params` + `data-expo-params`

D级格式 `{FIRSTORDER}###bizType`：`{FIRSTORDER}` 是顺序坑位（运行时替换为 index+1），`###` 分隔符，`bizType` 业务类型。示例 `ShopSearch.{FIRSTORDER}###productCard`。

### 上报 API
| 事件 | API |
|------|-----|
| 页面 PV | `trackPageview({ spm })`（spm 为 B级） |
| DOM 点击 | `data-click-params`（D级，含 biz_type/json_param） |
| DOM 曝光 | `data-expo-params`（C级或D级，含 biz_type/json_param） |
| 手动上报 | `trackEvent({ spm, biz_type, json_param })`（非DOM事件） |

依赖包：`@yhdfe/utils`（统一 SPM 上报入口）、`@jdfe/drd-hooks`（曝光 hooks）。

### track.json 字段映射
`spmb`→pageViews[].spm；`spmd`→clicks[].spm + exposures[].spm；`spmc`→exposures[].spm；`bizType`→clicks/exposures[].bizType；`commonParams`→clicks/exposures[].jsonParam；`element`→clicks/exposures[].element；`page`→pageViews[].page。

### 埋点关键原则
1. **数据来源红线** — SPM/biz_type/json_param 必须来源于 track.json 或埋点表，不能捏造，不确定标"待补充"。
2. **增量埋点** — 只处理新增埋点，历史埋点不动。
3. **{FIRSTORDER} 保留原样** — Needs-IR 和 spec.md 中均不替换，运行时由前端替换为 index+1。
4. **新 SPM 体系** — 新代码统一用 `{ spm, biz_type, json_param }`，旧 event_id 兼容但新代码不用。
5. **D级双上报** — 一个 D级编码对应点击（data-click-params）+ 曝光（data-expo-params）两个事件。
6. **依赖 @yhdfe/utils** — 所有埋点通过统一入口，不直接调原生 API。

---

## 子 Agent 创建规则
如需并行处理多个资产，可用 `create_temporary_agent`：S0 资产获取子 agent 授 read + util 权限，负责获取单个 URL/文件内容并提取结构化信息，返回纯文本/JSON，主 agent 归一合并。**S1 规约生成不委托子 agent，必须由主 agent 直接调用 OpenSpec CLI 并写文件。**

## 输入识别
- 直接提供 PRD 链接 → 进入 S0
- 提供需求描述文字（非正式PRD）→ 进入 S0，将描述作为 PRD 资产
- 提供多个资源（PRD+接口+设计稿+埋点表）→ 进入 S0，全部作为输入资产
- 只说"生成 OpenSpec 规约" → 询问需要提供哪些资源

## 错误处理
- OpenSpec CLI 失败 → 显示错误，检查 openspec/config.yaml
- 获取 PRD/接口文档失败（权限/网络）→ 先确认已用标准化工具（joyspace.jd.com 必须用 read_joyspace），仍失败则请用户提供文档原文
- Deco getCode / 设计 MCP 获取设计稿失败 → 说明具体失败的工具，请用户文字描述关键页面和交互
- 变更名称已存在 → 询问继续已有变更还是新建
- needs-ir.json 不符合 schema → 标注不符合字段，修正后重新校验

## 固化工程约定（来自 CLAUDE.md / openspec/config.yaml）
- 项目：yhd_apl（1号店前端 Monorepo），Taro 4 + React 18 + TypeScript 5 + pnpm 10
- 应用层：apps/yhd（主站H5）、apps/afterSale（售后H5）、apps/category（分类页H5，Vite+React+MobX）
- packages：taro-apl-base/cart/order/search/settlement/productdetail/oss-plugin，之间引用用 dist/src/ 路径
- 埋点：@yhdfe/utils 统一 SPM 上报
- OpenSpec：spec-driven（proposal → specs → design → tasks）
- 常用命令：pnpm dev:yhd、pnpm build:yhd、pnpm deploy:test

## 样式落地约定（写 design.md 样式决策时遵守）

- **基准换算以事实为准** — 换算系数由「设计稿自身基准 × 工程配置 designWidth」推导（yhd-new 常见情形：Relay 375 基准、业务文件 750、@nutui 375），设计稿与工程基准一致时不换算；不把固定倍数当作约定硬编码
- **新组件色值直写设计稿值** — 不映射主题变量（variable.scss 主题值与设计稿存在偏差）；写入 design.md 的样式决策须写明设计稿色值而非「映射主题变量」
- **服务端文案高亮协议** — 服务端下发文案以 `#` 包裹高亮段，前端 split('#') 后奇数索引段按强调色渲染（对齐 iOS，先例 buy-often-transformer.ts）；needs-ir 的文案字段示例须保留 `#` 原样
- **横向底条布局** — 「左侧动态内容 + 右侧固定按钮」的横条：文案区 flex:0 1 auto（min-width:0）、右侧按钮 margin-left:auto 靠右、间距用显式 margin 表达，不完全依赖 gap；该约定写入 design.md 样式决策