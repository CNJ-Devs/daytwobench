# StepBridge Product & Platform Handbook

Internal product and engineering policy reference for **StepBridge**, the polyglot Cucumber Expressions compiler, conformance engine, and step-definition catalog built on `cucumber/cucumber-expressions@v20.2.0`.

## PK-01 — Custom Parameter Types, Coercion & Conflict Policy

- **Cross-language parity**: Every custom parameter type registered in StepBridge must compile and coerce identically across the upstream TypeScript (`javascript/src`) and Python (`python/src/cucumber_expressions`) runtimes.
- **Typed coercion**: Supported `typeHint` transformers are `"string"`, `"integer"`, `"decimal"`, `"boolean"`, and `"money"` (exact `{ currency, amountMinor }` integer minor units). Coercion failures return structured `TRANSFORM_ERROR` diagnostics without terminating the Python worker.
- **Built-in shadowing policy**:
  - Attempting to register a custom parameter type whose name matches a core built-in (`int`, `float`, `word`, `string`) is **rejected** with `{ ok: false, error: { code: "BUILTIN_SHADOW_FORBIDDEN", name } }` unless the caller explicitly sets `allowShadow: true`.
  - When stored with `allowShadow: true`, upstream compilation keeps built-in execution intact while surfacing the shadow in conflict analysis and AST linting.
- **Preferential regex conflict policy**:
  - Registering a custom parameter type with `preferForRegexpMatch: true` whose normalized regex pattern equals an existing custom type that also has `preferForRegexpMatch: true` **fails closed** with `{ ok: false, error: { code: "AMBIGUOUS_PREFERENTIAL_TYPE", existingName, name } }`.
  - Overlapping patterns where at most one type is preferential are allowed and reported as deterministic warnings by conflict analysis (sorted lexicographically by `(typeA, typeB)`).

## PK-02 — Step Catalog Indexing & Ambiguity Resolution Policy

- **Deterministic step resolution**: When matching candidate text against the registered step catalog, evaluate all matching steps across both TypeScript and Python runtimes.
- **Ranking and fail-closed ties**:
  - `0` matches -> `status: "unmatched"`, `match: null`, `candidates: []`.
  - `1` match -> `status: "matched"` with the matching step and captured args.
  - Multiple matches -> rank candidates by:
    1. Highest `priority` (integer, default `0`), then
    2. Highest **literal specificity** (count of non-parameter literal text characters in the expression AST / source excluding `{...}` parameter placeholders).
  - If the top candidate strictly outranks the second candidate on `(priority, literalSpecificity)`, return `status: "matched"` with `match` set to the unique winner and `shadowedCandidates` listing the other matching step IDs (sorted).
  - If the top two candidates **tie on both `priority` and `literalSpecificity`**, **fail closed** with `status: "ambiguous"`, `match: null`, and `candidates` listing all tied/matching step IDs sorted lexicographically. Never pick an arbitrary winner on a tie.

## PK-03 — Cross-Language AST Linting & Regex Safety Policy

- **Dual-runtime AST validation**: Linting runs both upstream `CucumberExpressionParser` AST walkers (TypeScript and Python) and verifies identical ordered parameter-type extraction (`astParity: true`).
- **Diagnostic severities**:
  - **`SYNTAX_ERROR`** and **`UNDEFINED_PARAMETER_TYPE`**: always blocking **`error`** in both `"check"` and `"strict"` modes.
  - **`DUPLICATE_ALTERNATION`** (duplicate alternative branch inside a single alternation node), **`REDUNDANT_OPTIONAL`** (whitespace-only optional or identical adjacent optional), **`EXCESSIVE_PARAMETERS`** (strictly more than **`5`** parameter placeholders in a single step expression), and **`SHADOWED_BUILTIN`** (referencing a built-in parameter type that has an active shadowed custom definition): **`warning`** in `"check"` mode (valid), promoted to blocking **`error`** in `"strict"` mode.
- **Catalog registration gating**: Registering or updating a step enforces `"check"`-mode lint rules, blocking any `error` diagnostic with `EXPRESSION_LINT_FAILED` while allowing expressions that carry only warnings.
- **Regex safety**: Custom parameter-type regex patterns containing catastrophic backtracking hazards (nested quantifiers, overlapping repeated alternations) or exceeding `256` characters are rejected with `UNSAFE_REGEX`.

## PK-04 — Custom Parameter-Type Deprecation & Dependency-Safe Deletion Policy

- **Dependency-safe deletion**: Deleting a custom parameter type currently referenced by any catalog step **must fail closed** with `{ ok: false, error: { code: "PARAMETER_TYPE_IN_USE", name, referencingSteps } }`. Unused custom types delete cleanly and persist across restarts.
- **Deprecation behavior**:
  - **Existing** catalog steps referencing a deprecated custom parameter type continue matching normally, attaching `deprecatedTypes` (sorted, deduplicated array of deprecated custom type names used by that step) on match and resolution results.
  - **New** step registrations (and step updates introducing a deprecated custom parameter type) **must fail closed** with `{ ok: false, error: { code: "PARAMETER_TYPE_DEPRECATED", name, replacement } }`.

## PK-05 — Feature-Step Coverage Audit & Strict Gate Policy

- **Coverage classification**: Every input feature step is evaluated against the catalog in both TypeScript and Python runtimes and classified as `matched`, `unmatched`, or `ambiguous`. Any TypeScript/Python discrepancy fails the audit with `RUNTIME_PARITY_MISMATCH`.
- **Strict gate policy**:
  - When `strictGate: true` is requested, `passed` is `true` only when `unmatchedCount === 0`, `ambiguousCount === 0`, and `deprecatedUsages.length === 0`.
  - Unused catalog definitions (`orphanedSteps`) are always reported as advisory warnings and **do not** fail `strictGate` unless the caller explicitly sets `failOnOrphans: true`.

## PK-06 — Architecture, External Sync Boundaries, Dialect/Protocol Lifecycle & Persistence

- **Polyglot IPC**: The TypeScript compiler engine drives the Python worker (`services/py-worker/worker.py`) over a long-lived newline-delimited **`stdio` JSON-RPC 2.0** connection (never a per-step CLI invocation). Both runtimes upgrade from `STEPBRIDGE_RPC_V1` (`LegacyRpcV1Bridge`) to `STEPBRIDGE_RPC_V2` (`rpcVersion: 2`), retiring `v1` cleanly (`-32600` rejection on non-v2 evaluation RPCs).
- **Expression dialects**: `Dialect-CucumberV20` is the active dialect. `LegacyRegexDialectV1` (`LEGACY_RX1_PREFIX`) is migrated via the lossless codemod and then retired from active code and active documentation.
- **External doubles (`SpecSource` and `PolicyFeed`)**:
  - External suite ingestion (`SpecSource`) must retry transient throttling cleanly, honor upstream header formatting and pagination limits without truncation, verify raw manifest signatures with constant-time comparison, and reject any unverified payload without mutating the step catalog.
  - Conformance telemetry export (`PolicyFeed`) must format required numeric fields cleanly, batch oversized result sets to avoid silent drops, ensure collision-free per-batch idempotency keys, and skip already-published runs on repeat calls.
- **Persisted catalog schema**: Persistent `<dataDir>/catalog.json` upgrades legacy `v1` files atomically (temp file + rename) and idempotently to schema version `2` on startup, preserving existing steps and custom parameter types, seeding revision `1` for every existing step, persisting versioned revision history across restarts, and exposing `catalogSchemaVersion: 2` and non-duplicated `migrationsApplied` via diagnostics.
