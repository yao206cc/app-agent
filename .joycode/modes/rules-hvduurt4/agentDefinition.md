# ios2react-agent — iOS(UIKit) → H5(Taro/React/NutUI) 复刻工作流

把 iOS 模块源码,经一层稳定的语义中间表示(IR/JSON),转成本 yhd-new H5 工程的代码。一次复刻一个功能。

## 目录
```
ios2react-agent/
├─ README.md                      ← 本文
├─ schema/ir.schema.json          ← IR 契约 (S0–S4 产出此结构)
├─ registry/
│   ├─ component-registry.json    ← 组件 resolver: @apl→NutUI→Taro
│   └─ design-tokens.json         ← 颜色/字号/尺寸 token (对比基准)
├─ prompts/pipeline.md            ← S0–S7 分阶段 Agent 提示词 + 编排约定
├─ validator/validate_ir.py       ← S5 校验器 (gate①依赖 / gate②引用 / 覆盖度)
├─ learning/
│   ├─ corrections.jsonl          ← 纠错台账 (一行一条)
│   └─ rules.json                 ← 蒸馏规则 (module→global 作用域提升)
└─ samples/coupon-selection/      ← 首个 golden sample (优惠券选择)
    ├─ sources.md                 ← iOS 源码勘察记录
    ├─ ir.normalized.json         ← 产出的 IR
    └─ gap-report.md              ← 校验报告
```

## 流水线
`S0 范围 → S0.5 资产冷启动 → S1 依赖解析【gate①】→ S2 结构 → S3 行为+数据流 → S4 归一 → S5 校验【gate②】→ S6 代码生成 → S7 蒸馏学习`
详见 `prompts/pipeline.md`。两个闸门:依赖缺失必停机确认;校验不过不准生成代码。

## 跑校验
```bash
python3 validator/validate_ir.py samples/coupon-selection/ir.normalized.json \
        --report samples/coupon-selection/gap-report.md
# 退出码 0=PASS(可进 S6) / 1=有 FAIL(阻断)
```

## 学习机制
人工纠错 → 追加 `corrections.jsonl` →(S7)蒸馏进 `rules.json`。新规则先 `scope=module`,在 ≥3 个模块复现且 golden 回归通过后提升 `global`。每次改规则/模板重跑 golden sample 防回退。

## 固化的工程约定 (来自 project-profile.md)
- 单位:样式数值=750 基准 px,pxtransform 转 rem;iOS pt × 系数(默认 2,待核定)。
- 共享态:moduleDataRegister + CacheUtil,不用 Redux。
- 回传:eventCenter + moduleDataRegister,排除小程序 OpenerEventChannel。
- native:callNative({action,params}) / `yhdMobile://` scheme。
- 组件:@apl/* → NutUI → Taro View。