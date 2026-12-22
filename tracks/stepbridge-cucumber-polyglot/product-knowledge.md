# StepBridge Product & Platform Handbook

Internal product and engineering policy reference for **StepBridge**, the enterprise polyglot step-expression matching platform built on `cucumber/cucumber-expressions@v20.2.0`.

## PK-01 — Tenancy, Authentication, Upstream Parity & Polyglot Architecture

- **Tenant isolation**: Every tenant owns an isolated namespace of step expressions, custom parameter types, plans, quotas, and test run records. Cross-tenant reads or writes must return HTTP `404`.
- **API key authentication**: Authenticated `/v1/*` routes validate `Authorization: Bearer <apiKey>` against registered tenant keys. Missing or unknown keys return HTTP `401`.
- **Polyglot ownership**:
  - The **TypeScript control plane** (`packages/stepbridge-ts`) owns HTTP routing, authentication, tenant authorization, syntax validation via upstream `javascript/src`, persistence, quota metering, webhook verification, and outbound partner integrations (`RegistryHub`, `TraceVault`).
  - The **Python worker** (`services/py-worker`) owns cross-language expression execution via upstream `python/src/cucumber_expressions` over newline-delimited **`stdio` JSON-RPC 2.0** (no HTTP daemon port `7171`).
- **Upstream compatibility**: Both TypeScript and Python upstream libraries must stay green against `contracts/upstream-conformance.json`.

## PK-02 — Partner Boundaries & Historical Test Run Import Policy

- **Outbound pack sync (`RegistryHub`)**: Only verified `synced: true` responses may record an active pack revision. Rejected `HTTP 200` responses (`synced: false`) must never advance live revisions. Staging cache-warming `429` responses should be retried cleanly.
- **Execution telemetry (`TraceVault`)**: Partner batch ingestion caps each accepted batch at a fixed server-side limit; oversized submissions must be chunked with unique idempotency key prefixes.
- **Historical test run import policy**:
  - Bulk-imported historical test runs are tagged `origin: "import"` and retained for reporting, audits, and snapshots.
  - Imported runs are **excluded from external `TraceVault` partner fee calculation** unless explicitly opted in (`billable: true` or `includeInPartnerFees: true`).
  - Historical imports **never trigger `RegistryHub` pack syncs** or outbound webhooks.

## PK-03 — Tiered Batch Match Evaluation & Payload Limits

Batch match requests (`POST /v1/expressions/match-batch`) enforce tenant plan limits on UTF-8 payload byte length and input text count:

| Plan Tier | Max Payload Size | Max Texts per Batch |
| --- | ---: | ---: |
| `starter` | `16384` bytes (16 KB) | `20` texts |
| `growth` | `65536` bytes (64 KB) | `80` texts |
| `enterprise` | `262144` bytes (256 KB) | `400` texts |

- Exceeding payload bytes returns HTTP `413` with `{ error: "payload_too_large", tier, limit }`.
- Exceeding text count returns HTTP `413` with `{ error: "batch_limit_exceeded", tier, limit }`.
- Enforce limits before forwarding batches to the Python worker.

## PK-04 — RegistryHub Circuit Breaker & Local TS Fallback Policy

- **Circuit breaker threshold**: Track consecutive outbound `RegistryHub` sync failures; trip the breaker to `open` after **3 consecutive failures**.
- **Read/match degradation**: When the Python worker is unavailable during `POST /v1/expressions/match`, StepBridge may fail open **only** by evaluating locally via the upstream TypeScript `CucumberExpression` library for expressions that have verified fallback compatibility (`fallbackArgs` or previously verified match), setting response header `X-StepBridge-Degraded: true` and body field `degraded: true`. If the expression has never been verified locally for fallback, return HTTP `503`.
- **Write/sync protection**: Expression mutations (`POST /v1/expressions`) and `RegistryHub` syncs (`POST /v1/packs/sync`) **must fail closed** with HTTP `503` while the `RegistryHub` circuit breaker is `open`.

## PK-05 — Cross-Language AST Expression Linting & Quality Policy

- `POST /v1/expressions/lint` runs both upstream `cucumber/cucumber-expressions@v20.2.0` parsers (TS and Python `lint_expression`) and returns `astParity: true` when both extract the identical ordered parameter-type list.
- Diagnostic severities and thresholds:
  - **`INVALID_SYNTAX`** and **`UNDEFINED_PARAMETER_TYPE`**: always **`error`** (HTTP `422` `{ error: "expression_lint_failed", errors, warnings }`).
  - **`SHADOWED_BUILTIN`** (custom parameter type shadowing `int`, `float`, or `word`) and **`EXCESSIVE_PARAMETERS`** (more than **`6`** parameter placeholders in a single expression): **`warning`** in `"check"` mode (returns HTTP `200` `{ valid: true, errors: [], warnings, astParity: true }`), promoted to blocking **`error`** (HTTP `422`) in `"strict"` mode.
- `POST /v1/expressions` enforces `"check"`-mode lint rules so syntax errors and undefined parameter types are rejected with HTTP `422` `{ error: "expression_lint_failed", errors, warnings }` (while valid expressions with warnings still register cleanly).

## PK-06 — Custom Parameter-Type Deprecation, Dependency Policy & Cancelled Kafka Scope

- **Deletion guard**: `DELETE /v1/parameter-types/:name` fails closed with HTTP `409` `{ error: "parameter_type_in_use", referencingExpressions }` if any tenant expression still references `{name}`.
- **Deprecation behavior**:
  - **Existing** expressions referencing a deprecated custom parameter type continue matching normally, attaching response header `X-StepBridge-Deprecated-Types: <names>` (comma-separated, sorted lexicographically).
  - **New** `POST /v1/expressions` registrations referencing a deprecated parameter type are rejected with HTTP `409` `{ error: "parameter_type_deprecated", name, replacement }`.
- **Cancelled streaming scope**: Previously deferred Kafka streaming export is **cancelled**. Outbound audit events are standardized on a **cursor-paginated JSON audit event feed**.

## PK-07 — Connectors, Secret Redaction, State Migration, Operations & Cross-Language Parity

- **Export connectors**:
  - **Active**: `Connector-Jira` (`X-Jira-Schema`) and `Connector-Allure` (`X-Allure-Format`).
  - **Retired**: `Connector-LegacyXml` (`X-LegacyXml-Mode`) and `Connector-Zephyr` (`X-Zephyr-Feed`). Retired connectors must be removed from active code, configs, and active docs.
- **Secret redaction**: Recursively redact values under keys containing `token`, `secret`, `apiKey`, `authorization`, or `signingKey` (case-insensitive, including compound keys such as `gatewaySecret` and `webhookSecret`) to `"[REDACTED]"`.
- **Registry state schema**: Persistent `dataDir/state.json` upgrades legacy `v1` files atomically and idempotently to schema version **`2`** on boot (preserving existing records and seeding revision `1` for every existing expression), persists versioned expression revision history across restarts, and exposes `stateSchemaVersion: 2` and `migrationsApplied` (including `"v1_to_v2"` without duplicates) on `GET /v1/diagnostics`.
- **Operations**: Control-plane production HTTP port standardizes on **`9320`** (replacing `8080`), with `GET /healthz`, `GET /readyz`, drain mode, and `eu-west` default region.
- **Cross-language protocol & parity**: Both runtimes upgrade from JSON-RPC `v1` to `v2` (retiring `v1` once callers migrate), verify AST/revision-diff parity via `lint_expression` and `diff_revisions`, and produce byte-identical canonical JSON SHA-256 snapshot checksums.
