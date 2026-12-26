<p align="center">
  <img src="../assets/daytwobench-banner.png" alt="DayTwoBench — Evaluating AI Coding Workflows Beyond Day One" width="100%" />
</p>

<h1 align="center">DayTwoBench</h1>

<p align="center">
  <strong>Measuring how coding workflows hold up over time.</strong><br />
  面向长周期软件维护（持续迭代、需求演变、复杂度增长与冷启动协作）的工作流无关基准测试规范。
</p>

<p align="center">
  <a href="../.github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/daytwobench/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="../schemas/"><img src="https://img.shields.io/badge/Schemas-6_contracts-9A6700?style=plastic&labelColor=444D56" alt="Schemas: 6 contracts" /></a>
  <a href="../schemas/metrics.catalog.json"><img src="https://img.shields.io/badge/Metrics-53_defined-6E7781?style=plastic&labelColor=444D56" alt="Metrics: 53 defined" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/daytwobench?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.de.md">Deutsch</a> · 简体中文
</p>

> 本文为英文主文档 [README](../README.md) 的译本。完整规范以英文版及 [`docs/`](../docs/) 为唯一真相源。

---

## 评测维度

四大核心评测维度由 [`schemas/metrics.catalog.json`](../schemas/metrics.catalog.json) 中定义的 53 项自描述指标（含不参与排名的诊断项）支撑：

| 维度 | 衡量重点 |
| :--- | :--- |
| **演进稳定性（Evolution Stability）** | 持续叠加变更下的交付可靠性、回归保持能力与故障韧性 |
| **代码库自洽性（Codebase Coherence）** | 需求变更与旧集成下线时，代码、测试、运维配置与仓库记录之间的内部一致性 |
| **协作可理解性（Collaborative Comprehension）** | 无历史上下文的冷启动人类或 AI Agent 协作者理解仓库不变量与决策依据的清晰度 |
| **Token 与时间经济性（Token &amp; Time Economy）** | 整体 Token 与耗时效率，以及维护开销随代码库增长的扩展表现 |

## 仓库内容

| 路径 | 覆盖范围 |
| :--- | :--- |
| [`docs/methodology.md`](../docs/methodology.md) | 实验设计、四大核心维度、诚信原则与方法论边界 |
| [`docs/track-contract.md`](../docs/track-contract.md) | 工作流无关赛道包结构、中立性规则、`protectedPaths`、评分器契约与规范摘要 |
| [`schemas/`](../schemas/) | 六份正本契约：[`exam.schema.json`](../schemas/exam.schema.json)、[`handoff-qa.schema.json`](../schemas/handoff-qa.schema.json)、[`grader-results.schema.json`](../schemas/grader-results.schema.json)、[`graders.d.ts`](../schemas/graders.d.ts)、[`metrics.schema.json`](../schemas/metrics.schema.json)、[`metrics.catalog.json`](../schemas/metrics.catalog.json) |
| [`scripts/verify-tracks.mjs`](../scripts/verify-tracks.mjs) | 离线校验器，检查 Schema、赛道卫生性、中立性、评分器契约、`trackVersion` 单调递增与规范 SHA-256 摘要 |
| [`skills/daytwobench-track/`](../skills/daytwobench-track/SKILL.md) | 赛道编写、评分器设计与盲测校准 Skill（`npx skills add CNJ-Devs/daytwobench --skill daytwobench-track`） |
| [`studio/`](../studio/README.zh-CN.md) | DayTwoBench Studio — 本地评测工作台、CLI、沙箱运行器与可复现报告 |

## 离线校验

需要 **Node.js >= 22.18.0** 与 **pnpm**（`packageManager: pnpm@9.0.0`）。

```sh
pnpm install --frozen-lockfile

# Verify schemas and any tracks under ./tracks
node scripts/verify-tracks.mjs
# or: pnpm run verify:tracks

# Verify an external track directory or a single track package
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks>
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks> --track <track-id>
```

## 本地工作台（Studio）

使用 DayTwoBench Studio 在本地运行评测、检查基于 Git 的 Forge，并发布可复现的对比结果。安装与界面使用见 [`studio/README.zh-CN.md`](../studio/README.zh-CN.md)；由 Agent 驱动的 CLI 流程见 [`studio/docs/agent-cli.md`](../studio/docs/agent-cli.md)。

## 诚信原则

完整规则见 [`docs/methodology.md`](../docs/methodology.md#4-evaluation-integrity-principles)：

- **严格分母** — 提前中止的运行保留为终态结果；通过率按完整赛道或阶段总数计算，成本与耗时均值仅按实际尝试的任务计算。
- **盲测与防作弊** — 锁定 `protectedPaths`、离线沙箱与确定性 diff/日志扫描，防止弱化测试或泄露工作流身份。
- **输入身份与版本化赛道快照** — `trackVersion` 与规范 SHA-256 摘要共同确立输入身份与信任等级；任何对已发布赛道的修改都必须严格递增 `trackVersion`，确保各快照独立可复现且结果不会跨版本混比。
- **统计诚实** — 多次试验报告方差、`pass^k` 可靠性与配对显著性区间，无显著差异的结果标注 `n.s.`。

## 引用

```bibtex
@misc{daytwobench2026,
  title  = {DayTwoBench: Evaluating AI Coding Workflows Beyond Day One},
  author = {DayTwoBench Contributors},
  year   = {2026},
  url    = {https://github.com/CNJ-Devs/daytwobench}
}
```

## 许可证

[MIT](../LICENSE)
