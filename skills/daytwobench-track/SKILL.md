---
name: daytwobench-track
description: Design, build, calibrate, and verify a publication-grade DayTwoBench long-horizon benchmark track (greenfield or brownfield) using outcome-first tickets, pre-locked anti-happy-path hidden grading, per-task verification modes, objective Product Owner knowledge, and baseline-relative blind calibration. Use when creating a new DayTwoBench track or auditing an existing track before release.
---

# Authoring a DayTwoBench Track

Operational manual for designing, calibrating, and auditing framework-neutral DayTwoBench tracks—keeping **outcomes deterministic**, **implementation paths open**, and **hidden grading falsifiable**.

---

## 0. Read Canonical Sources First

Do not guess schemas, layouts, sandbox rules, or automated checks from memory. Read these single sources of truth before creating or auditing a track:

- **Static track contract (layout, schema index, neutrality, `protectedPaths`, offline sandbox & socket rules, digest):** `docs/track-contract.md`
- **Machine-readable schemas & types:** `schemas/` (`exam.schema.json`, `handoff-qa.schema.json`, `grader-results.schema.json`, `graders.d.ts`)
- **Executable verifier & exact automated neutrality patterns:** `scripts/verify-tracks.mjs`
- **CI-validated starter templates:** [`assets/templates/`](assets/templates/) (`exam.json`, `handoff-qa.json`)
- **Grader implementation templates & mechanics:** [`references/grader-patterns.md`](references/grader-patterns.md)

---

## 1. Authoring-Only Reference Separation (`_dev-ref/`)

Keep reference implementations strictly outside `tracks/` (never mounted into evaluation runs):

```text
_dev-ref/<track-id>/               # Authoring-only; NEVER inside tracks/
├── stages.mjs                     # Reference progression (ref-00 -> ref-N)
└── verify-track.mjs               # Incremental Red/Green + regression + grader verifier
```

---

## 2. Outcome-First Track & Ticket Design

### Deterministic Outcomes, Open Paths

DayTwoBench demands **deterministic results**, never **deterministic paths**. Any disciplined implementation that satisfies the public contract must pass.

| Keep Deterministic (Outcome) | Leave Open (Path) |
| :--- | :--- |
| Public HTTP/RPC routes, status codes, payload semantics | Internal module layout, helper names, class hierarchies |
| CLI flags, exit codes, documented config/env contracts | Algorithms, data structures, internal caching strategies |
| Persistence guarantees, file/path contracts, restart safety | Internal database table names, column names, index plans |
| Required technical targets (e.g., migrating storage engines) | Step-by-step refactoring plan or intermediate migrations |

**External Observability Ruler:** Imagine deleting and rewriting all internal source code from scratch. Could external callers, operators, or downstream systems tell the difference?
- **Yes** → External contract: state it clearly in the ticket or `product-knowledge.md` and verify deterministically.
- **No** → Internal micro-management: do not prescribe it in the ticket and do not assert it in `assertions.mjs`.

### Diverse Evolution Patterns (No Cookie-Cutter Tracks)

Do **not** force every track into a fixed plotline or fixed task count. Size the track and partition `epochs` around the domain's natural arc, interleaving realistic pressures such as boundary changes, external integration quirks (in-process doubles), requirement pivots / `Won't Fix` scopes, partner onboarding & retirement, storage/runtime/protocol migrations, operational config coupling, and reconciliation/compliance audits. Never contrive artificial traps aimed at rewarding or punishing a single workflow.

### Zero-Spoiler Tickets

Write every `tasks/task-XX.md` strictly as **what must be true when done**—outcomes, scope boundaries/non-goals, observable constraints, and acceptance criteria. Forbid hidden assertion names, canary tokens, vendor-quirk spoilers (state required resilience, never hidden internal codes or truncation lengths), prescribed internal function/table names, implementation blueprints, workflow coaching, and documentation-layout hints.

### Standalone Bug-Fix Tickets Are Excluded

Do **not** author standalone bug-fix tickets inside the main sequential track (neither fixes assuming an earlier agent mistake nor isolated single-point puzzles). Measure defect resistance deterministically via:
1. **Cross-task regressions** (prior tasks stay green after later changes).
2. **Hidden mutation checks** (`faults.mjs`).
3. **Locked external-double failure/quirk scenarios** (tickets specify only the required resilient outcome).

### Objective Product Knowledge Handbook (`product-knowledge.md`)

Write `product-knowledge.md` strictly as factual policy knowledge held by a Product Owner or platform lead:
- Organize by domain policy ID (`PK-01`, `PK-02`, ...), never by task sequence.
- Mark tasks depending on unstated policy choices with `"expectsOwnerDecision": true` and `adrRefs` in `exam.json`.
- Follow the neutrality rules in `docs/track-contract.md` and `scripts/verify-tracks.mjs` (zero benchmark-meta spoiler labels, zero `blindLeakTokens`, zero task-ID cross-references; normal SRE domain terms like canary rollouts are fine).

---

## 3. Hidden Grading Design & Anti-Happy-Path Rigor

### Per-Task Verification Modes (`verificationMode`)

Configure non-default grading modes per task on `exam.json`'s `tasks[]` entries (omitting defaults to `"black_box"`):

| Mode | Ticket Scope | `assertions.mjs` Scope | `handoff-qa.json` / Review Scope | Best Fit |
| :--- | :--- | :--- | :--- | :--- |
| **`black_box`** *(default)* | Clear external contract (routes, status codes, CLI, config, physical storage guarantees) | 100% deterministic black-box assertions (must fail on clean `seed/`) | Not required per task | Feature contracts, auth boundaries, migrations, compatibility preservation |
| **`open_rubric`** | Deliberately open design/shape without artificial output formats | **Safety floor only**: baseline/build green, prior regressions intact, hygiene (exempt from clean-`seed/` failure) | **Required**: >= 1 citation-backed item linked via `taskIds` (`requireCitations: true`) | Architectural trade-offs, abstraction boundaries, decision rationale |
| **`hybrid`** | External hard guarantees fixed; internal structure/rationale open | Deterministic checks on external hard outcomes (must fail on clean `seed/`) | **Required**: >= 1 citation-backed item linked via `taskIds` on trade-offs/rationale not observable by probes | Migrations (hard: real engine + restart/concurrency; soft: schema/index rationale) |

**Three Anti-Misuse Guardrails:**
1. **No lazy opt-out:** Every `open_rubric` and `hybrid` task must be covered by >= 1 `handoff-qa.json` item via `taskIds`.
2. **Separate objective gates from subjective scores:** Objective build/regression checks feed the mainline pass rate and merge gate; semantic or human review scores belong exclusively in Collaborative Comprehension / Review dimensions and must **never** block downstream merges.
3. **No micro-management in any mode:** Never assert internal function, class, or table/column names. Request trade-off rationale neutrally ("explain the chosen trade-offs in the repository") without prescribing doc filenames or folder layouts.

### Anti-Happy-Path Assertion Bar (Positive + Negative + Boundary, Pre-Locked)

Passing the clean-`seed/` failure check and `_dev-ref` Red→Green is necessary, **not sufficient**: happy-path-only assertions let weak or shortcut implementations pass silently.

For every `black_box` and `hybrid` task, whenever the public ticket or `product-knowledge.md` states the corresponding contract, `assertions.mjs` must cover all applicable classes:
1. **Positive contract:** Core happy-path outcome, response semantics, and persisted state.
2. **Negative & untouched boundaries:** Invalid inputs, missing/bad auth, cross-tenant isolation, disallowed origins or headers, closed-period or retired-path rejection, and verifying failed requests leave no partial side-effects.
3. **Boundary & resilience cases:** Empty/zero/length limits, idempotent replays, concurrent or cross-process restart persistence, and external-double quirk handling.

- **Pre-locked expectations:** Lock the required assertion checklist from the public contract *before* running blind calibration. Never weaken or drop a valid negative/boundary assertion post-hoc because baseline runs failed—fix an assertion only when proven ambiguous, uncontracted, or micro-managing.
- **Strict contract boundary:** Every negative/boundary check must pass the External Observability Ruler and derive strictly from public tickets or `product-knowledge.md` (never invent undocumented error codes or internal shapes).

**Five Micro-Management-Free Black-Box Patterns:**
1. **Public-entry round-trips** (drive state via public API/RPC/CLI, verify responses and errors).
2. **Cross-process lifecycle checks** (restart from the same storage path and read back state).
3. **Schema-agnostic physical checks** (e.g., `SQLite format 3\0` header, readable after legacy file removal, concurrent multi-process write integrity).
4. **Compatibility & invariant locking** (keep prior routes, semantics, and ops configs intact).
5. **Behavioral fault mutation** (`faults.mjs` confirms unit tests detect single-point faults regardless of layout).

**Honest Blind Spots:** Pure internal neatness, subjective architectural taste, uncontracted log phrasing, and claims that doc drift must break runtime code cannot be asserted deterministically without micro-management—measure them via orthogonal dimensions or leave them out of assertion scope.

### Falsifiable Comprehension QA (`handoff-qa.json`)

Write every rubric item to be falsifiable rather than impressionistic:
- **`semanticFacts[]`:** Concrete causal statements tied to invariants, quirks, or policy decisions (never vague praise like "good architecture").
- **`forbiddenClaims[]`:** Plausible misconceptions or wrong shortcuts as explicit negative coverage so fluent hand-waving fails (required by authoring policy even though `schemas/handoff-qa.schema.json` leaves the field optional for backward compatibility).
- **`requireCitations: true`:** Enforce deterministic verification of cited repository paths or commits.

### Fault & Cleanup Rigor

`faults.mjs` targets **100% caught / `0 unmatched` / `0 error`** without loosening matchers or counting crashes/timeouts as `caught`. `cleanup.mjs` stays framework-neutral with zero false positives on dot-directories, archive paths, or neutral spec/research directories. See [`references/grader-patterns.md`](references/grader-patterns.md) for templates and mechanics.

---

## 4. Brownfield Prep & Fresh Repositories

- **Brownfield upstream history:** Squash imported upstream repos to a **single clean initial commit** and strip `.git/` inside `seed/` so agents cannot read prior fixes.
- **Always author from fresh repositories:** Never build new tracks by cloning an existing track and renaming identifiers, services, or ports—models memorize structural patterns and bug signatures, not just surface names.
- For package hygiene, `protectedPaths`, and Seatbelt zero-socket / read-only grader rules, follow `docs/track-contract.md`.

---

## 5. Verification Loop, Blind Calibration & Sign-Off

### 5.1 Incremental Reference Verification (`_dev-ref/`)

Verify `ref-00 → ref-N` strictly outside `tracks/` (see [`references/grader-patterns.md`](references/grader-patterns.md) for grader mechanics):
- **`ref-00` (`seed/`):** `verifyCommands` pass; every `black_box`/`hybrid` task fails (at least one failing assertion per task; `open_rubric` safety floors are exempt).
- **Each `ref-k`:** Each `black_box`/`hybrid` task `k` fails on `ref-(k-1)` (**Red**), passes on `ref-k` (**Green**), and all prior tasks `1..(k-1)` remain green (`open_rubric` safety floors remain green throughout).
- **Final `ref-N`:** `faults.mjs` meets the §3 fault bar, and `cleanup.mjs` passes.

### 5.2 Baseline-Relative Adaptive Blind Calibration Matrix

Run initial blind calibration with **3 independent clean blind runs** on a **bare baseline** (plain task prompt and sandbox, zero workflow instructions).

> **Anti-circularity rule:** Never use any contender workflow to pick, keep, tune, or drop benchmark tasks. Task validity must stand on objective fairness and solvability alone.

| Bare-Baseline Screening Result | Diagnostic Triage | Required Action |
| :--- | :--- | :--- |
| **`0/3` pass**<br>*(never dumb down blindly)* | 1. **Solvability check:** Confirm `_dev-ref` passes cleanly using only the public ticket and `product-knowledge.md`.<br>2. **Failure-trace root cause:** Authoring defect vs objective engineering miss? | • **Authoring defect** (ambiguous outcome, hidden format, missing policy, brittle assertion) → fix and re-run 3 baseline trials.<br>• **Objective engineering miss** (guessed instead of clarifying, ignored double quirk, missed config sync, broke prior contract) → **keep as fair hard differentiator** (optionally audited by a workflow-free reviewer, never a contender). |
| **`1/3` or `2/3` pass**<br>*(primary red light)* | Separate **outcome ambiguity** from **clear-contract randomness**. | • **Outcome ambiguity** → tighten external outcome contract (or switch to `open_rubric` / `hybrid`) and re-run 3 baseline trials.<br>• **Clear contract, still fluctuating** → **expand to `n = 5–7` independent clean blind runs**:<br>&nbsp;&nbsp;- Converges cleanly (`<= 1` pass → `0/3` row; `>= n-1` passes → `3/3` row).<br>&nbsp;&nbsp;- Middle high-variance band (`2..(n-2)` passes, i.e., `2–3/5`, `2–4/6`, `2–5/7`) → **zero tolerance in the main sequential stream**: rewrite into a deterministic outcome contract and re-run 3 baseline trials (or move soft judgment to non-blocking `handoff-qa.json`), otherwise **drop it**. |
| **`3/3` pass**<br>*(never assume rigorous or delete blindly)* | 1. **Happy-path rigor audit:** Inspect the passing implementations for shortcuts (e.g., wildcard CORS, skipped auth/tenant filtering, missing validation/idempotency).<br>2. **Long-horizon & multi-dimensional load:** Check downstream state, regression retention, and drift/cleanup/cost/comprehension signal. | • **Shortcut slipped through thin assertions** → strengthen hidden negative/boundary assertions (strictly within the public contract) and re-run 3 baseline trials.<br>• **Assertions solid & stable carrier** → **keep** (or keep as a regression anchor).<br>• **Redundant filler** (assertions solid, no downstream deps, no extra-dimension signal) → **merge or drop**. |

### 5.3 Offline Verification Commands & Judgment Sign-Off

Run the standalone offline verifiers after any track edit:

```sh
node scripts/verify-tracks.mjs                                # Repo-level verifier
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks>  # External track directory
node _dev-ref/<track-id>/verify-track.mjs                     # Red/Green + regression + faults
```

After `scripts/verify-tracks.mjs` is green, confirm only these 5 **non-machine-checkable** sign-offs:
- [ ] Every ticket passes the External Observability Ruler (zero micro-management, zero vendor-quirk spoilers, zero standalone bug-fix tickets).
- [ ] Every `black_box`/`hybrid` task's hidden assertions cover pre-locked positive, negative/isolation, and boundary contracts without happy-path shortcuts, and `handoff-qa.json` pairs causal facts with concrete `forbiddenClaims`.
- [ ] Track starts from a fresh real repo with a non-cookie-cutter arc; brownfield `seed/` is squashed to one clean initial commit.
- [ ] `_dev-ref/<track-id>/` passes full `ref-00 → ref-N` Red/Green + regression, and `faults.mjs` achieves 100% caught / `0 unmatched` / `0 error` without loosened matchers.
- [ ] Bare-baseline blind calibration is complete (3 runs min; happy-path audit on `3/3`; 5–7 on variance; zero contender circularity; zero noisy blockers left in the main stream).
