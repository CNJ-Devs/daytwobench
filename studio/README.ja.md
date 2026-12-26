![DayTwoBench](web/public/daytwobench-banner.png)

# DayTwoBench Studio

[English](README.md) · 日本語 · [한국어](README.ko.md) · [Español](README.es.md) · [Deutsch](README.de.md) · [简体中文](README.zh-CN.md)

*Evaluating AI Coding Workflows Beyond Day One*

DayTwoBench Studio は、AI コーディングのワークフローごとに、変更を重ねながらリポジトリを保守する力を比較します。まずは `mini-oracle-ts` の 3 件のチケットで、各ワークフローの成果と、発生した不具合やその修正を確認できます。

**トラック**は初期状態のファイル、チケット、採点プログラムを提供します。各**評価アーム**は独立したリポジトリで 1 つのワークフローを実行します。**仮想プロダクトオーナー**はチケットと製品知識に基づいて質問に答えます。変更の検証と Git 履歴の管理はホストが担当します。

## コーディングエージェントに依頼する

エージェントでリポジトリを開き、[CLI ガイド](docs/agent-cli.md) に従うよう依頼します。

> Studio を準備し、`mini-oracle-ts` で事前に計画を書くワークフローと Agent Default を比較してください。まず実験計画を見せて、私の承認を待ってください。開始したらすぐに進捗のリンクを送り、判断が必要なときはこのチャットで質問し、終了時に監査結果をまとめてください。

## ローカルで起動する

Node.js、pnpm、Git を用意します。[実行要件](docs/agent-cli.md#prepare-the-checkout) を確認し、`studio/` または展開したソースアーカイブのルートで次のコマンドを実行します。ビルド済みなら `setup` は省略できます。

```sh
./daytwobench doctor
./daytwobench setup
./daytwobench up --tracks-dir ./tracks
```

`up` が返すループバック URL を開きます。ポートを変える場合は、毎回同じ `--port` を指定します。CLI が管理するサーバーは `down` で停止できます。

## 4 つのワークスペース

| ワークスペース | 用途 |
| --- | --- |
| Launcher | トラック、ワークフロー、実行環境を選び、開始前に互換性と予算を確認します。 |
| Live Mission | 進捗を追い、質問に答え、個別のアームを停止または再開します。 |
| Forge Board | Issue、プルリクエスト、検証記録、差分、マージを確認します。 |
| Evidence Lab | タスクごとの成果を比較し、リグレッションを追跡して、選択した結果を書き出します。 |

画面とレポートの言語は個別に選べます。テーマはシステムに合わせるか、ライトまたはダークに固定できます。チケット、コード、会話記録は原文のまま表示されます。

## 比較を実行する

組み込みの対照アームは `agent-default` のみです。[宣言型パッケージ](workflows/README.md) をインポートまたはマウントして比較対象を追加します。まず同梱トラックをオフラインで確認します。

```sh
./daytwobench gate mini-oracle-ts --tracks-dir ./tracks --skip-llm-gate
```

各アームでトラックのリビジョン、モデル、プロファイルを揃えます。開始前に[実験計画](docs/agent-cli.md#prepare-and-launch)を確認し、費用と隔離設定を承認します。

JSON CLI の使い方は `./daytwobench help`、フォアグラウンド実行のオプションは `pnpm bench --help` で確認できます。

## 証拠を確認して検証する

Evidence Lab でアーム、指標、比較基準を選びます。絞り込んでも元の判定は変わりません。証拠一式を書き出すには、採点済みの実行 ID を `RUN_ID` に設定します。

```sh
./daytwobench view "$RUN_ID" --list
./daytwobench export-bundle "$RUN_ID" result.tar.gz
./daytwobench verify-bundle result.tar.gz
```

静的検証ではアーカイブ内部の整合性を確認します。指紋の照合には独立した信頼できるレジストリが必要です。いずれの検査でも、署名のないアーカイブの作成者は証明できません。

[独立した再評価](docs/agent-cli.md#portable-evidence-and-independent-verification)には、内容が完全に一致する信頼済みのトラックを用意し、`--regrade` を指定します。採点はオフラインのサンドボックスで行われ、モデルは呼び出されません。

## 隔離、プライバシー、費用

- 実行前にトラックのコードを確認します。Seatbelt または Docker を明示的に選び、サンドボックスの問題を解決してから続行します。
- 認証情報はホストに置き、実行ディレクトリは非公開にします。証拠を共有する前にコードと会話を確認します。
- 実行、再試行、追加の採点ではモデル利用料が発生することがあります。使用量が届く前にリクエストが予算を超える可能性があります。

## ガイド

- [CLI、判断の依頼、長時間の実行](docs/agent-cli.md)
- [トラック、インポート、採点](docs/tracks.md)
- [ワークフローパッケージとツール](workflows/README.md)
- [モデルと料金](models/README.md)
- [エージェントハーネス](harnesses/README.md)
- [Forge とホストの検証記録](docs/forge.md)
- [Docker による隔離](docs/docker.md)

## メンテナー向け

ローカルでのリリース検証と CI の対象範囲は[貢献ガイド](AGENTS.md#content-and-verification)を参照してください。

```sh
pnpm test:release
pnpm provenance:verify
pnpm package:source
```

ソースアーカイブと SHA-256 チェックサムは `release/` に出力されます。ローカルの実行記録、認証情報、インストール済みの依存関係は含まれません。
