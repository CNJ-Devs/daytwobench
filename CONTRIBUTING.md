# Contributing to DayTwoBench

DayTwoBench is built in the open, and contributions of all sizes are welcome, from rough track ideas to new benchmark tracks, fixes to existing tracks, schema or verifier improvements, methodology feedback, and translations.

## Start a Conversation

Have an early idea, a question about benchmark design, or want to see where help is most useful? Feel free to drop into [GitHub Discussions](https://github.com/CNJ-Devs/daytwobench/discussions) anytime. Of course, this is completely optional, just a relaxed place to bounce ideas around before putting in heavy work. If you already have a concrete track idea and want structured feedback, you can also open a [New Track Proposal](.github/ISSUE_TEMPLATE/2_new_track.yml).

## Contributing to Tracks

New tracks and fixes to existing tracks (such as grader bugs, platform compatibility issues, or ambiguous tickets) are both welcome. Start with [`docs/track-contract.md`](docs/track-contract.md) and [`docs/methodology.md`](docs/methodology.md), or install the authoring skill to work with your coding agent:

```sh
npx skills add CNJ-Devs/daytwobench --skill daytwobench-track
```

See [`skills/daytwobench-track/SKILL.md`](skills/daytwobench-track/SKILL.md) for the full design, grading, and calibration manual. Tracks need to follow the current contract, stay workflow-agnostic (avoiding bias toward or against any specific workflow, with reference solutions kept out of `tracks/`), and pass `pnpm run verify:tracks` (after `pnpm install --frozen-lockfile`; requires Node.js `>= 22.18.0` and `pnpm`). When modifying any file under a published `tracks/<track-id>/`, bump `trackVersion` upward in `exam.json` (PR CI checks this with `node scripts/verify-tracks.mjs --base <base-sha>`, and you can run `--base origin/main` locally).

Beyond static checks, it really helps to test a new or updated track end-to-end locally before opening a PR (verifying a reference progression and running a few clean trials on a plain, workflow-free baseline; see [`skills/daytwobench-track/SKILL.md`](skills/daytwobench-track/SKILL.md#52-baseline-relative-adaptive-blind-calibration-matrix)). When you open the PR, adding a short note with what you observed makes it much easier for everyone to evaluate, for example:
- What real-world post-Day-One pressures and stack the track covers (and what it doesn't aim to measure).
- How you kept the checks fair, neutral, and focused on observable outcomes rather than happy-path shortcuts.
- Your self-test results (which model or agent you ran, per-task pass/fail notes, and any variance or adjustments you made).

> **Tooling note:** You can use [**DayTwoBench Studio**](studio/README.md), the local evaluation workbench in [`studio/`](studio/), to run, calibrate, and compare tracks locally (see [`studio/docs/agent-cli.md`](studio/docs/agent-cli.md) for agent-driven CLI workflows). Anytime you have an early draft and want help testing it, feel free to share it in [GitHub Discussions](https://github.com/CNJ-Devs/daytwobench/discussions).

## Other Contributions

For changes to docs, schemas, the verifier, or translations, make sure `pnpm run verify:tracks` passes locally before opening a PR (CI runs it on every pull request). For changes under [`studio/`](studio/), see [`studio/AGENTS.md`](studio/AGENTS.md) and [`studio/README.md`](studio/README.md). See [`AGENTS.md`](AGENTS.md) for current repository conventions.
