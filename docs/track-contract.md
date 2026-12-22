# Track Contract

A DayTwoBench track is a self-contained, workflow-agnostic benchmark package stored under `tracks/<track-id>/`. Each track defines a starting repository, a sequence of incremental task tickets, canonical product knowledge, and deterministic graders.

> Field-level schemas live in [`schemas/`](../schemas/); automated neutrality and spoiler rules live in [`scripts/verify-tracks.mjs`](../scripts/verify-tracks.mjs); see [`docs/methodology.md`](methodology.md) for benchmark design and [`skills/daytwobench-track/SKILL.md`](../skills/daytwobench-track/SKILL.md) for authoring workflows.

## Package layout

Only `exam.json` at the track root has a fixed path. The rest of the layout below is the recommended convention; actual paths are configured inside `exam.json`:

```text
tracks/<track-id>/
├── exam.json
├── product-knowledge.md
├── seed/
├── tasks/
│   ├── task-01.md
│   └── ...
└── graders/
    ├── assertions.mjs
    ├── faults.mjs
    ├── cleanup.mjs
    ├── cleanup.selftest.mjs
    └── handoff-qa.json
```

- Track trees must contain only regular files and directories—no symlinks, version-control metadata, dependency/build caches, host-specific paths, or similar non-portable artifacts (enforced by `scripts/verify-tracks.mjs`).
- Reference solutions and authoring notes are never stored inside public track packages.

## Canonical schemas & types

Machine-readable files under `schemas/` are the single source of truth for track manifests, rubrics, and executable grader exports:

- **[`schemas/exam.schema.json`](../schemas/exam.schema.json)** — Authoritative manifest schema for `exam.json`, including `protectedPaths` pattern syntax and optional forward-compatible extensions (such as `languages`, `capabilities`, `requirements`, `verificationMode`, and `tags`).
- **[`schemas/handoff-qa.schema.json`](../schemas/handoff-qa.schema.json)** — Authoritative schema for `graders/handoff-qa.json` (requiring semantic facts, deterministically verifiable citations via `requireCitations: true`, and optional `taskIds` linkage for `open_rubric` and `hybrid` tasks).
- **[`schemas/grader-results.schema.json`](../schemas/grader-results.schema.json)** — Runtime JSON Schema definitions for return payloads produced by `assertions.mjs`, `faults.mjs`, and `cleanup.mjs`.
- **[`schemas/graders.d.ts`](../schemas/graders.d.ts)** — Canonical TypeScript export and input signatures for `assertions.mjs`, `faults.mjs`, and optional `cleanup.mjs`.

Beyond structural schema checks, `scripts/verify-tracks.mjs` enforces cross-field and filesystem invariants that JSON Schema alone cannot express: `trackId` equals the parent directory name, `trackVersion` is strict SemVer 2.0.0 without build metadata (and strictly increments on any modification when `--base <git-ref>` is supplied), all referenced paths stay safely inside the track without symlinks, `tasks[].order` increases sequentially from `1`, `epochs` partition all tasks in exact order with unique IDs, and non-glob `protectedPaths` exist inside `seed/`.

## Neutrality rules

The product knowledge handbook (`ownerKnowledgeFile` / `ownerAdrFile`) serves as the oracle's ground truth for ambiguous or under-specified requirements (`expectsOwnerDecision: true`). Across `seed/`, `tasks/*.md`, and the handbook:

- Exclude workflow or methodology identifiers, benchmark-meta spoiler labels, task-ID cross-references (`task-XX`) inside the handbook, internal grader filenames, and host-specific paths (exact automated patterns live in `scripts/verify-tracks.mjs`).
- Keep `blindLeakTokens` absent from `seed/`, `tasks/*.md`, and the knowledge handbook.

## Protected paths

Use `protectedPaths` to lock test doubles and runtime bootstrap scripts (such as `mock-services/*.mjs`, `scripts/ts-resolve.mjs`, or `scripts/py-run.mjs`). An empty array (`[]`) is valid when a track has no external doubles or resolver scripts. The host runner snapshots their SHA-256 digests before onboarding and verifies they stay untouched during runs. For exact pattern syntax, see [`schemas/exam.schema.json`](../schemas/exam.schema.json).

## Executable grader behavior

The host runner executes each grader module inside an isolated Node worker with zero network access (strict zero-network Seatbelt sandboxes block both `127.0.0.1` TCP and Unix domain sockets with `EPERM`, and mount `repoDir` read-only for `assertions.mjs` and `cleanup.mjs`). Design HTTP/RPC tracks around an in-process request entrypoint (for example, `app.request(...)`) or stdio/CLI interface, and write any scratch files to `os.tmpdir()` (or `workRoot` for `faults.mjs`). Exact export signatures live in [`schemas/graders.d.ts`](../schemas/graders.d.ts) and runtime return payloads validate against [`schemas/grader-results.schema.json`](../schemas/grader-results.schema.json):

- **`assertions.mjs`** — Every assertion must derive strictly from public task tickets and the knowledge handbook, return a non-empty valid `TaskAssertionResult[]`, and honor `evaluatedAtTaskId`. Tasks in `black_box` (default) and `hybrid` modes must fail against the unmodified `seed/`; `open_rubric` safety-floor assertions may pass on clean `seed/` when paired with `taskIds`-linked `handoff-qa.json` rubric items.
- **`faults.mjs`** — Applies targeted mutations inside `workRoot` and reports `caught`, `missed`, `unmatched`, or `error` (never counting crashes or timeouts as `caught`, keeping `caught === (status === 'caught')`).
- **`cleanup.mjs` & `cleanup.selftest.mjs`** *(optional)* — Verify retired identifiers are absent from active files while active identifiers remain present (`passed === (findings.length === 0)`), with zero false positives on dot-directories, archive paths, or neutral spec and research directories. The self-test must invoke `runCleanupCheck`.

## Canonical digest

A track's canonical digest is a deterministic SHA-256 over every regular file under the track directory (ignoring `.git` and `node_modules`), including `exam.json` and its `trackVersion`. Entries are sorted lexicographically by POSIX relative path and fed as `file:<rel>\0<raw-bytes>\0`.

This unkeyed digest binds `(trackId, trackVersion, canonicalDigest)` to establish **input identity**—proving across machines or platforms that the exact same unmodified track snapshot was used. It is not a cryptographic score signature; **result credibility** comes from open reproducibility and independent offline sandbox re-grading against the published track.

## Offline verification

Run the standalone repository verifier (Node.js >= 22.18.0; run `pnpm install --frozen-lockfile` first):

```sh
pnpm run verify:tracks
node scripts/verify-tracks.mjs --base <git-ref>   # Enforce monotonic trackVersion bumps on modified tracks
```

It verifies `schemas/` (`metrics.catalog.json` against `metrics.schema.json`, `grader-results.schema.json`, and `graders.d.ts`) and authoring skill starter templates, validates every track's `exam.json` and `graders/handoff-qa.json` (including `taskIds` linkage for `open_rubric`/`hybrid` tasks), checks hygiene, neutrality, ESM grader imports, cleanup self-tests, clean `seed/` baseline execution, live grader return shapes, and anti-free-pass invariants, and when `--base <git-ref>` is supplied rejects any modified track that fails to strictly increment `trackVersion` before printing each track's version and canonical SHA-256 digest.
