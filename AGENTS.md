# AGENTS.md

Guidance for AI coding agents working in the DayTwoBench repository.

## Verification Commands

Keep `scripts/verify-tracks.mjs` free of third-party dependencies (Node.js >= 22.18.0 built-ins only, no `npm install` required):

```sh
node scripts/verify-tracks.mjs
node scripts/verify-tracks.mjs --track <track-id>   # Single track
```

## Repository Layout

- [`schemas/`](schemas/) — Machine-readable schemas, grader types, and the metrics catalog.
- [`scripts/`](scripts/) — Repository maintenance and verification scripts.
- `tracks/` — Self-contained, workflow-agnostic benchmark track packages.
- [`docs/`](docs/) — Benchmark methodology and track contract documentation.
- [`skills/`](skills/) — Public Agent Skills for DayTwoBench workflows.

## Boundaries

- **Avoid duplicating contracts:** Reference canonical schemas or source definitions instead of repeating field tables, signatures, or rule lists in prose.
- **Track neutrality & immutability:** Public tracks under `tracks/` must stay strictly workflow-agnostic (zero workflow/methodology names, benchmark-meta spoilers, external runtime dependencies, or host paths). Never mutate published tracks.
- **Keep authoring scratch untracked:** Never commit `_dev-ref/`, run outputs, or disposable scratch files into Git.
