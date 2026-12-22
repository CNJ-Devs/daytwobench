<p align="center">
  <img src="assets/daytwobench-banner.png" alt="DayTwoBench — Evaluating AI Coding Workflows Beyond Day One" width="100%" />
</p>

<h1 align="center">DayTwoBench</h1>

<p align="center">
  <strong>Measuring how coding workflows hold up over time.</strong><br />
  A workflow-agnostic benchmark specification for evaluating long-horizon software stewardship — iterative changes, shifting requirements, growing complexity, and cold-start collaboration.
</p>

<p align="center">
  <a href=".github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/daytwobench/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="schemas/"><img src="https://img.shields.io/badge/Schemas-6_contracts-9A6700?style=plastic&labelColor=444D56" alt="Schemas: 6 contracts" /></a>
  <a href="schemas/metrics.catalog.json"><img src="https://img.shields.io/badge/Metrics-53_defined-6E7781?style=plastic&labelColor=444D56" alt="Metrics: 53 defined" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/daytwobench?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  English · <a href="i18n/README.ja.md">日本語</a> · <a href="i18n/README.ko.md">한국어</a> · <a href="i18n/README.es.md">Español</a> · <a href="i18n/README.de.md">Deutsch</a> · <a href="i18n/README.zh-CN.md">简体中文</a>
</p>

---

## What It Measures

Four core evaluation dimensions are backed by 53 self-describing metrics (including non-ranked diagnostics) defined in [`schemas/metrics.catalog.json`](schemas/metrics.catalog.json):

| Dimension | Focus |
| :--- | :--- |
| **Evolution Stability** | Delivery reliability, regression retention, and fault resilience as sequential changes compound over time |
| **Codebase Coherence** | Internal alignment across code, tests, operational configs, and repository records as requirements shift and legacy integrations retire |
| **Collaborative Comprehension** | How clearly the repository communicates its invariants and decision rationale to a cold-start human or AI agent collaborator |
| **Token & Time Economy** | Overall token and wall-clock efficiency, and how maintenance overhead scales as the codebase grows |

## Repository Contents

| Path | Scope |
| :--- | :--- |
| [`docs/methodology.md`](docs/methodology.md) | Experimental design, four core dimensions, integrity principles, and methodological boundaries |
| [`docs/track-contract.md`](docs/track-contract.md) | Workflow-agnostic track package layout, neutrality rules, `protectedPaths`, grader contracts, and canonical digests |
| [`schemas/`](schemas/) | Six canonical contracts: [`exam.schema.json`](schemas/exam.schema.json), [`handoff-qa.schema.json`](schemas/handoff-qa.schema.json), [`grader-results.schema.json`](schemas/grader-results.schema.json), [`graders.d.ts`](schemas/graders.d.ts), [`metrics.schema.json`](schemas/metrics.schema.json), and [`metrics.catalog.json`](schemas/metrics.catalog.json) |
| [`scripts/verify-tracks.mjs`](scripts/verify-tracks.mjs) | Offline verifier for schemas, track hygiene, neutrality, grader contracts, monotonic `trackVersion` bumps, and canonical SHA-256 digests |
| [`skills/daytwobench-track/`](skills/daytwobench-track/SKILL.md) | Track authoring, grading, and blind-calibration skill (`npx skills add CNJ-Devs/daytwobench --skill daytwobench-track`) |
| [`studio/`](studio/README.md) | DayTwoBench Studio — local evaluation workbench, CLI, sandboxed runner, and reproducible reporting |

## Offline Verification

Requires **Node.js >= 22.18.0** and **pnpm** (`packageManager: pnpm@9.0.0`).

```sh
pnpm install --frozen-lockfile

# Verify schemas and any tracks under ./tracks
node scripts/verify-tracks.mjs
# or: pnpm run verify:tracks

# Verify an external track directory or a single track package
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks>
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks> --track <track-id>
```

## Local Workbench (Studio)

Use DayTwoBench Studio to run evaluations locally, inspect the Git-backed Forge, and publish reproducible comparisons. For setup and UI usage, see [`studio/README.md`](studio/README.md); for agent-driven CLI workflows, see [`studio/docs/agent-cli.md`](studio/docs/agent-cli.md).

## Integrity Principles

See [`docs/methodology.md`](docs/methodology.md#4-evaluation-integrity-principles) for full benchmark-wide rules:

- **Strict denominators** — Early-stopped runs remain terminal results; pass rates divide by full track or epoch sizes while cost and duration means divide strictly by attempted tasks.
- **Blind evaluation & anti-gaming** — Locked `protectedPaths`, offline sandboxing, and deterministic diff/log scans guard against test weakening and workflow leakage.
- **Input identity & versioned track snapshots** — `trackVersion` and canonical SHA-256 digests establish input identity and trust tiers; any modification to a published track must strictly increment `trackVersion` so snapshots stay independently reproducible without mixing results across versions.
- **Statistical honesty** — Multi-trial runs report variance, `pass^k` reliability, and paired significance intervals, marking non-significant deltas as `n.s.`.

## Citation

```bibtex
@misc{daytwobench2026,
  title  = {DayTwoBench: Evaluating AI Coding Workflows Beyond Day One},
  author = {DayTwoBench Contributors},
  year   = {2026},
  url    = {https://github.com/CNJ-Devs/daytwobench}
}
```

## License

[MIT](LICENSE)
