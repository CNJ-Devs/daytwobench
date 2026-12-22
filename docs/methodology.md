# DayTwoBench Methodology

DayTwoBench evaluates coding workflows on **long-horizon software stewardship**: the ability to evolve a living repository safely across a sequence of incremental engineering tasks while preserving prior invariants, architectural coherence, and cold-start collaborative clarity. This document defines the benchmark's experimental design, evaluation dimensions, integrity principles, open challenges, and evolvable boundaries.

> For exact metric definitions see [`schemas/metrics.catalog.json`](../schemas/metrics.catalog.json); for static track layout and grader contracts see [`docs/track-contract.md`](track-contract.md); for track authoring and calibration workflows see [`skills/daytwobench-track/SKILL.md`](../skills/daytwobench-track/SKILL.md).

---

## 1. Why Long-Horizon Software Stewardship

Single-shot coding benchmarks measure whether an agent can solve an isolated problem against a static snapshot. In practice, shipping the first working patch is only the beginning—the hardest engineering challenges surface as a codebase **evolves over time**—for example:

- **Continuous feature iteration.** Successive tasks and small local shortcuts accumulate until late-stage features trigger subtle regressions in earlier guarantees.
- **Requirement pivots.** Business rules shift mid-project—such as changes to pricing models, retention policies, or interface semantics—requiring coherent updates across runtime logic, tests, operational configs, and any repository records; otherwise residuals such as stale assumptions, legacy branches, or outdated contracts silently contradict the new behavior.
- **Integration onboarding and retirement.** External partners are onboarded, consolidated behind shared abstractions, and eventually retired. Incomplete retirement leaves residuals such as dead routes, stale headers, orphaned configuration, or outdated references across the repository.
- **Architecture and ops migrations.** Transitions such as storage engine switches, protocol updates, or port and gateway changes require synchronized updates across runtime code, declarative operational configs (e.g., `compose.yml`, `Caddyfile`, `env.contract.json`), and any accompanying operational notes; without coordination, runtime behavior and deployment contracts silently diverge.
- **Cold-start collaboration.** Whenever work resumes without prior chat history—such as a fresh AI agent session, another contributor stepping in, or even the original author revisiting earlier code—collaboration happens cold from the repository itself. If the rationale behind key design constraints and external quirks is missing or contradictory, even a green test suite cannot prevent regressions.

DayTwoBench isolates these longitudinal pressures by comparing workflows over the same multi-epoch task sequence under identical model, harness, and environment controls.

---

## 2. Controlled Experimental Design

Every DayTwoBench comparison holds all non-workflow variables constant so observed score differences are attributable to the evaluated **Arm** (workflow package):

| Control Variable | How It Is Held Constant |
| :--- | :--- |
| **Model** | Identical model identifier, reasoning settings, and pricing metadata across arms |
| **Harness** | Identical execution harness and version (with isolated config directories) |
| **Seed repository** | Byte-identical starter repository commit (`seedCommit`) with clean single-commit history |
| **Task stream** | Identical sequential task tickets delivered one turn at a time; future tickets are withheld until their turn |
| **Owner profile** | Identical virtual Product Owner profile and objective `product-knowledge.md` handbook |
| **Execution sandbox** | Identical offline sandbox (`Seatbelt` / `bwrap` / `Docker`), read-only Git metadata, and locked `protectedPaths` |
| **Local Forge protocol** | Host-controlled local Git and offline Issue/PR tracker applying symmetric merge and verification gates |

### Orthogonal Track Design

Benchmark suites vary orthogonally across architecture stacks and starting conditions rather than tying the methodology to a single language or fixed track list:

- **Greenfield** — Starts from a clean or minimal starter repository with no legacy codebase constraints, measuring how well a workflow builds and sustains order from scratch.
- **Brownfield** — Evolves an existing repository (such as a pinned upstream open-source fork) under pre-existing conventions, legacy constraints, and potentially stale repository records.

Longer tracks may partition their task stream into sequential **Epochs** (`E1`–`En`)—time-ordered evaluation windows rather than rigid plot templates—so longitudinal trends can be measured even as pressures such as feature iteration, ambiguous requirements, external integration quirks, partner lifecycle changes, migrations, operational config coupling, and compliance checks interleave organically. All tracks execute completely offline with zero runtime network access; third-party dependencies and vendor quirks are modeled via deterministic in-process doubles locked under `protectedPaths`.

---

## 3. Four Core Evaluation Dimensions

DayTwoBench measures software stewardship along four high-level dimensions:

1. **Evolution Stability** — Delivery reliability, regression retention, and fault resilience as sequential changes compound over time.
2. **Codebase Coherence** — Internal alignment across code, tests, declarative operational configs, and any accompanying repository context or project records as the repository evolves and legacy integrations retire.
3. **Collaborative Comprehension** — How clearly the repository communicates its invariants and decision rationale to any cold-start human or AI agent collaborator operating without prior conversation context.
4. **Token & Time Economy** — Overall token and wall-clock efficiency, and how maintenance overhead scales as the codebase grows.

Each dimension tracks both terminal outcomes and longitudinal trajectories across epochs (such as survival curves, regression attribution, churn, and overhead scaling). Exact metric definitions, units, directions, scopes, and denominator rules live in the single self-describing catalog: [`schemas/metrics.catalog.json`](../schemas/metrics.catalog.json) (validated by [`schemas/metrics.schema.json`](../schemas/metrics.schema.json)).

---

## 4. Evaluation Integrity Principles

DayTwoBench enforces four benchmark-wide integrity rules (exact per-metric denominators are declared in [`schemas/metrics.catalog.json`](../schemas/metrics.catalog.json)):

1. **Strict denominators (no early-stop inflation).** Early-stopped arms remain terminal results rather than being dropped. Pass rates always divide by the full track or full epoch size (unreached tasks count as failures), while per-epoch cost and duration means divide strictly by attempted tasks so zero-cost unreached tasks never make an early failure look artificially cheap.
2. **Blind evaluation and anti-gaming isolation.** Locked `protectedPaths`, offline sandboxing, and deterministic diff/log scans prevent test weakening (such as deleted tests, `.skip`, or `.todo`) or boundary tampering. Comprehension grading hides workflow identities and deterministically verifies citations against repository files and Git history.
3. **Input identity, independent verification, and versioned track snapshots.** Deterministic digests across engine, track, workflow package, model, and profile establish **input identity** and classify runs into three trust tiers (`official_unmodified` for official engine, track, workflow package, and profile; `official_benchmark_custom_contender` for custom or forked workflow packages; `custom_or_modified` for modified engine/track or mixed-release resumes). Because unkeyed digests alone never certify self-reported scores, **result credibility** rests on open reproducibility and portable bundles supporting independent offline sandbox re-grading (with cross-track aggregates applying lowest-common trust tiering so custom edits cannot hide behind official runs). Published track snapshots are locked by `(trackId, trackVersion, canonicalDigest)`: any modification to a published track must strictly increment `trackVersion` in `exam.json` (producing a new digest and preventing results from mixing across versions), while expanding coverage or resisting long-term data exposure means authoring new tracks on fresh real repositories via the public track contract rather than shallow identifier renaming.
4. **Statistical honesty under stochastic variance.** Multi-trial runs report variance and `pass^k` reliability alongside paired significance intervals; differences lacking statistical significance are marked `n.s.`.

---

## 5. Limitations and Scope

DayTwoBench separates open methodological problems without a clean deterministic solution yet from evolvable engineering boundaries that can expand over time:

### Open Methodological Challenges

1. **The bug-fix benchmark dilemma.** Isolated single-point bug-fix tasks are either too easy for frontier bare models or overly sensitive to leakiness, failing to separate workflow quality. Conversely, testing fixes for bugs that emerge mid-trajectory breaks fairness because different workflows take different paths—some never introduce the defect or trigger it under incompatible conditions. DayTwoBench therefore excludes standalone bug-fix tickets and uses cross-task regression, targeted mutation faults, and external-double quirks as deterministic proxies; evaluating realistic long-horizon debugging fairly and deterministically remains an open problem.
2. **Compound real-world organizational ambiguity.** Individual technical challenges (such as faults, migrations, or concurrent branch conflicts) can in principle be modeled deterministically. What remains fundamentally hard to benchmark without losing determinism and fairness is compound non-technical ambiguity—such as conflicting product or business priorities, lossy information transfer, unwritten organizational context, and overlapping real-world noise.

### Evolvable Boundaries

1. **Single-branch sequential evolution.** Each arm currently merges sequentially to `main`; deterministic parallel branch-conflict scenarios are a plausible future extension.
2. **Offline in-process vendor doubles.** External integrations run deterministically in-process without live operational factors such as cloud latency jitter, network partitions, or real database failovers.
3. **Automated proxies and optional human review.** Executable assertions, mutation checks, cleanup scans, and citation-verified comprehension QA capture concrete engineering properties today; optional human-in-the-loop rubrics can be layered on where subjective domain design taste matters.
