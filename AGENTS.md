# AGENTS.md

Guidance for AI coding agents working in the DayTwoBench repository.

## Verification Commands

Install root devDependencies with `pnpm install --frozen-lockfile` (Node.js >= 22.18.0), then run the verifier:

```sh
pnpm run verify:tracks
node scripts/verify-tracks.mjs --track <track-id>   # Single track
node scripts/verify-tracks.mjs --base origin/main   # Enforce trackVersion bumps on edits
```

## Repository Layout

- [`schemas/`](schemas/) — Machine-readable schemas, grader types, and the metrics catalog.
- [`scripts/`](scripts/) — Repository maintenance and verification scripts.
- `tracks/` — Self-contained, workflow-agnostic benchmark track packages.
- [`docs/`](docs/) — Benchmark methodology and track contract documentation.
- [`skills/`](skills/) — Public Agent Skills for DayTwoBench workflows.
- [`studio/`](studio/) — Local evaluation workbench, CLI, and sandbox runner (see [`studio/AGENTS.md`](studio/AGENTS.md)).

## Boundaries

- **Avoid duplicating contracts:** Reference canonical schemas or source definitions instead of repeating field tables, signatures, or rule lists in prose.
- **Track neutrality & versioning:** Public tracks under `tracks/` must stay strictly workflow-agnostic (zero workflow/methodology names, benchmark-meta spoilers, external runtime dependencies, or host paths). Any modification to a published track must strictly increment `trackVersion` in `exam.json`.
- **Keep authoring scratch untracked:** Never commit `_dev-ref/`, run outputs, or disposable scratch files into Git.
