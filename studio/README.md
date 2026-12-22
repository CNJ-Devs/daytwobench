![DayTwoBench](web/public/daytwobench-banner.png)

# DayTwoBench Studio

English · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Deutsch](README.de.md) · [简体中文](README.zh-CN.md)

*Evaluating AI Coding Workflows Beyond Day One*

DayTwoBench Studio compares how AI coding workflows maintain a repository over a sequence of changes. Start with the three tickets in `mini-oracle-ts` and inspect what each workflow delivers, breaks and repairs.

A **track** supplies the starting tree, tickets and graders. Each **arm** runs one workflow in its own repository. The **virtual product owner** answers product questions from the ticket and product knowledge. The host verifies changes and owns the Git history.

## Ask your coding agent

Open the checkout in your agent and point it to the [CLI guide](docs/agent-cli.md).

> Prepare Studio and compare a plan-first workflow with Agent Default on `mini-oracle-ts`. Show me the plan and wait for my approval. Once you start, send the live link, bring any decisions back to this chat and summarize the audit when the run ends.

## Start locally

Use Node.js, pnpm and Git. Check the [prerequisites](docs/agent-cli.md#prepare-the-checkout), then run these commands from `studio/` or the root of the extracted archive. Skip `setup` if the build is ready.

```sh
./daytwobench doctor
./daytwobench setup
./daytwobench up --tracks-dir ./tracks
```

Open the loopback URL returned by `up`. For a different port, pass `--port` consistently. Use `down` to stop the CLI-managed server.

## Four workspaces

| Workspace | What you can do |
| --- | --- |
| Launcher | Select a track, workflows and a runtime. Check compatibility and review budgets before starting. |
| Live Mission | Follow progress, answer questions and stop or resume an arm. |
| Forge Board | Inspect issues, pull requests, verification receipts, diffs and merges. |
| Evidence Lab | Compare deliveries by task, trace regressions and export selected results. |

Choose the interface and report languages independently. The theme can follow the system or stay light or dark. Tickets, code and recorded conversations keep their original wording.

## Run a comparison

`agent-default` is the only built-in control. Import or mount [declarative packages](workflows/README.md) to add contenders. Start with an offline check of the bundled track.

```sh
./daytwobench gate mini-oracle-ts --tracks-dir ./tracks --skip-llm-gate
```

Keep the track revision, model and profile fixed across arms. [Review the plan](docs/agent-cli.md#prepare-and-launch) and confirm the cost and isolation settings before launch.

Use `./daytwobench help` for the JSON CLI and `pnpm bench --help` for foreground runs.

## Inspect and verify evidence

Choose visible arms, metrics and a baseline in Evidence Lab. Filters leave the original verdict intact. Set `RUN_ID` to a scored run before exporting its complete evidence.

```sh
./daytwobench view "$RUN_ID" --list
./daytwobench export-bundle "$RUN_ID" result.tar.gz
./daytwobench verify-bundle result.tar.gz
```

Static verification checks the bundle’s internal integrity. A matching fingerprint requires an independent, trusted registry. Neither check proves who produced an unsigned archive.

For [independent replay](docs/agent-cli.md#portable-evidence-and-independent-verification), supply the exact trusted track and use `--regrade`. The offline sandbox runs its graders without calling a model.

## Isolation, privacy and cost

- Review track code before execution. Choose Seatbelt or Docker explicitly and resolve any sandbox failure before continuing.
- Keep credentials on the host and run directories private. Review code and conversations before sharing evidence.
- Live runs, retries and optional grading can incur model charges. A request can exceed the budget before its usage arrives.

## Guides

- [CLI, decisions and long runs](docs/agent-cli.md)
- [Tracks, imports and scoring](docs/tracks.md)
- [Workflow packages and tools](workflows/README.md)
- [Models and pricing](models/README.md)
- [Agent harnesses](harnesses/README.md)
- [Forge and host receipts](docs/forge.md)
- [Docker isolation](docs/docker.md)

## For maintainers

Follow the [contributor guide](AGENTS.md#content-and-verification) for local release checks and CI coverage.

```sh
pnpm test:release
pnpm provenance:verify
pnpm package:source
```

The source archive and SHA-256 checksum appear in `release/`. Packaging excludes local runs, credentials and installed dependencies.
