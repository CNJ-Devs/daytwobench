![DayTwoBench](web/public/daytwobench-banner.png)

# DayTwoBench Studio

[English](README.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Deutsch](README.de.md) · 简体中文

*Evaluating AI Coding Workflows Beyond Day One*

DayTwoBench Studio 比较不同 AI 编程工作流在连续改动中维护同一仓库的表现。从 `mini-oracle-ts` 的三张工单开始，逐步查看各工作流交付了什么、引入了哪些回归、又修复了哪些问题。

**赛道**提供初始仓库、工单和判分器。每个**实验臂**在独立仓库中运行一种工作流。**虚拟产品负责人**依据工单和产品知识回答问题。宿主负责验证改动和管理 Git 历史。

## 请编程助手代为操作

用编程助手打开仓库，请它按照 [CLI 指南](docs/agent-cli.md) 操作。

> 请准备好 Studio，在 `mini-oracle-ts` 上比较先写计划的工作流和 Agent Default。先给我看实验方案，等我确认再启动。启动后立即发来实时链接，有需要决策的问题就回到对话里问我，结束时总结审计结果。

## 本地启动

准备 Node.js、pnpm 和 Git。核对[运行条件](docs/agent-cli.md#prepare-the-checkout)后，在 `studio/` 或源码包解压后的根目录执行以下命令。已有完整构建时可跳过 `setup`。

```sh
./daytwobench doctor
./daytwobench setup
./daytwobench up --tracks-dir ./tracks
```

打开 `up` 返回的本机回环地址。若要更换端口，请在各次调用中使用相同的 `--port`。用 `down` 停止由 CLI 管理的服务。

## 四个工作区

| 工作区 | 用途 |
| --- | --- |
| Launcher | 选择赛道、工作流和运行环境，启动前检查兼容性并复核预算。 |
| Live Mission | 跟踪进度、回答问题、停止或续跑某个实验臂。 |
| Forge Board | 查看工单、拉取请求、验证回执、代码差异和合并记录。 |
| Evidence Lab | 逐题比较交付结果、定位回归并导出选定的结果。 |

界面和报告可分别选择语言。主题可跟随系统，也可固定为浅色或深色。工单、代码和对话记录保留原文。

## 运行对照实验

`agent-default` 是唯一内置对照臂。导入或挂载[声明式工作流包](workflows/README.md)即可添加参赛臂。先对内置赛道执行离线检查。

```sh
./daytwobench gate mini-oracle-ts --tracks-dir ./tracks --skip-llm-gate
```

各臂使用相同的赛道修订、模型和画像。启动前先[审阅实验方案](docs/agent-cli.md#prepare-and-launch)，确认费用和隔离设置。

用 `./daytwobench help` 查看 JSON CLI 用法，用 `pnpm bench --help` 查看前台运行选项。

## 查看和复核证据

在 Evidence Lab 中选择实验臂、指标和基线。筛选会保留原始判定。导出完整证据前，将 `RUN_ID` 设为已评分的运行 ID。

```sh
./daytwobench view "$RUN_ID" --list
./daytwobench export-bundle "$RUN_ID" result.tar.gz
./daytwobench verify-bundle result.tar.gz
```

静态核验检查证据包的内部完整性。核对指纹需要独立、可信的注册表。这两项检查都无法证明未签名归档的制作者身份。

如需[独立重评](docs/agent-cli.md#portable-evidence-and-independent-verification)，请提供内容完全一致的可信赛道并使用 `--regrade`。离线沙箱只运行判分流程，无需调用模型。

## 隔离、隐私与费用

- 执行前先审阅赛道代码。明确选择 Seatbelt 或 Docker，解决沙箱故障后再继续。
- 凭据留在宿主机，运行目录保持私密。分享证据前先检查代码和对话。
- 真实运行、重试和可选评测可能产生模型费用。用量回传前，单次请求就可能超出预算。

## 专题指南

- [CLI、人工决策与长时间运行](docs/agent-cli.md)
- [赛道、导入与评分](docs/tracks.md)
- [工作流包与工具](workflows/README.md)
- [模型与计价](models/README.md)
- [编程助手运行器](harnesses/README.md)
- [Forge 与宿主回执](docs/forge.md)
- [Docker 隔离](docs/docker.md)

## 维护者验收

本地发布检查与 CI 覆盖范围见[贡献指南](AGENTS.md#content-and-verification)。

```sh
pnpm test:release
pnpm provenance:verify
pnpm package:source
```

源码包和 SHA-256 校验文件生成在 `release/` 下。打包时会排除本地运行记录、凭据和已安装的依赖。
