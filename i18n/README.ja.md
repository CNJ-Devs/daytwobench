<p align="center">
  <img src="../assets/daytwobench-banner.png" alt="DayTwoBench — Evaluating AI Coding Workflows Beyond Day One" width="100%" />
</p>

<h1 align="center">DayTwoBench</h1>

<p align="center">
  <strong>Measuring how coding workflows hold up over time.</strong><br />
  長期的なソフトウェア保守（反復的な変更、変化する要件、増大する複雑性、コールドスタート協業）を評価するための、ワークフロー非依存のベンチマーク仕様です。
</p>

<p align="center">
  <a href="../.github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/daytwobench/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="../schemas/"><img src="https://img.shields.io/badge/Schemas-6_contracts-9A6700?style=plastic&labelColor=444D56" alt="Schemas: 6 contracts" /></a>
  <a href="../schemas/metrics.catalog.json"><img src="https://img.shields.io/badge/Metrics-53_defined-6E7781?style=plastic&labelColor=444D56" alt="Metrics: 53 defined" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/daytwobench?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · 日本語 · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.de.md">Deutsch</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

> 本ドキュメントは英語版の [README](../README.md) を正本（Canonical）とした翻訳です。仕様の詳細は [`docs/`](../docs/) を参照してください。

---

## 評価軸

4 つのコア評価軸は、[`schemas/metrics.catalog.json`](../schemas/metrics.catalog.json) に定義された 53 個の自己記述型指標（順位付け外の診断項目を含む）で裏付けられています：

| 評価軸 | 焦点 |
| :--- | :--- |
| **進化の安定性（Evolution Stability）** | 連続的な変更が積み重なる中での、提供物の信頼性、回帰保持力、障害耐性 |
| **コードベースの整合性（Codebase Coherence）** | 要件変化や旧連携の廃止に伴う、コード・テスト・運用設定・リポジトリ記録の内部整合性 |
| **協業理解度（Collaborative Comprehension）** | 事前文脈を持たないコールドスタートの人や AI エージェントにとっての、不変条件と設計判断の分かりやすさ |
| **トークン・時間経済性（Token &amp; Time Economy）** | 全体のトークン・実時間効率と、コードベース拡大に伴う保守オーバーヘッドの推移 |

## リポジトリ構成

| パス | 対象範囲 |
| :--- | :--- |
| [`docs/methodology.md`](../docs/methodology.md) | 実験設計、4 つのコア評価軸、健全性原則、手法上の境界 |
| [`docs/track-contract.md`](../docs/track-contract.md) | ワークフロー非依存のトラック構成、中立性ルール、`protectedPaths`、採点器コントラクト、正規ダイジェスト |
| [`schemas/`](../schemas/) | 6 つの正本コントラクト：[`exam.schema.json`](../schemas/exam.schema.json)、[`handoff-qa.schema.json`](../schemas/handoff-qa.schema.json)、[`grader-results.schema.json`](../schemas/grader-results.schema.json)、[`graders.d.ts`](../schemas/graders.d.ts)、[`metrics.schema.json`](../schemas/metrics.schema.json)、[`metrics.catalog.json`](../schemas/metrics.catalog.json) |
| [`scripts/verify-tracks.mjs`](../scripts/verify-tracks.mjs) | スキーマ、衛生性、中立性、採点器コントラクト、`trackVersion` 単調増加、正規 SHA-256 ダイジェストを検証するオフライン検証スクリプト |
| [`skills/daytwobench-track/`](../skills/daytwobench-track/SKILL.md) | トラック作成・採点設計・ブラインド校正スキル（`npx skills add CNJ-Devs/daytwobench --skill daytwobench-track`） |
| [`studio/`](../studio/README.ja.md) | DayTwoBench Studio — ローカル評価ワークベンチ、CLI、サンドボックス実行基盤、再現可能なレポート |

## オフライン検証

**Node.js >= 22.18.0** と **pnpm**（`packageManager: pnpm@9.0.0`）が必要です。

```sh
pnpm install --frozen-lockfile

# Verify schemas and any tracks under ./tracks
node scripts/verify-tracks.mjs
# or: pnpm run verify:tracks

# Verify an external track directory or a single track package
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks>
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks> --track <track-id>
```

## ローカルワークベンチ（Studio）

DayTwoBench Studioを使うと、ローカルで評価を実行し、Git ベースの Forge を確認して、再現可能な比較結果を公開できます。セットアップと UI の使い方は [`studio/README.ja.md`](../studio/README.ja.md)、エージェントによる CLI 実行手順は [`studio/docs/agent-cli.md`](../studio/docs/agent-cli.md) を参照してください。

## 健全性原則

詳細なルールは [`docs/methodology.md`](../docs/methodology.md#4-evaluation-integrity-principles) を参照してください：

- **厳密な分母定義** — 早期終了した実行も最終結果として保持し、通過率はトラック・エポック全体数で割り、コスト・時間平均は試行済みタスクのみで算出します。
- **ブラインド評価と不正防止** — ロックされた `protectedPaths`、オフライン隔離、決定論的な差分・ログ検査により、テスト弱体化やワークフロー情報漏洩を防ぎます。
- **入力同一性とバージョン管理されたトラックスナップショット** — `trackVersion` と正規 SHA-256 ダイジェストで入力同一性と信頼階層を確定し、公開トラックへの変更は必ず `trackVersion` を厳密に増加させて、スナップショットごとの独立再現性とスコアの非混在を保ちます。
- **統計的誠実性** — 複数試行では分散、`pass^k` 信頼性、対応あり信頼区間を報告し、有意差のない差分は `n.s.` と表記します。

## 引用

```bibtex
@misc{daytwobench2026,
  title  = {DayTwoBench: Evaluating AI Coding Workflows Beyond Day One},
  author = {DayTwoBench Contributors},
  year   = {2026},
  url    = {https://github.com/CNJ-Devs/daytwobench}
}
```

## ライセンス

[MIT](../LICENSE)
