# RelayGate Product & Platform Engineering Handbook

This handbook documents RelayGate's standing platform policies for multi-project LLM routing, token accounting, safety guardrails, storage durability, resilience, protocol lifecycle, and cost governance.

## PK-01 · Project Isolation & Operations Access Control

- Every `/v1/*` request is scoped to a project via the `X-Project-Id` header. Missing or blank project identifiers are rejected with `400 MISSING_PROJECT`.
- Cross-project resource lookups return `404 NOT_FOUND` rather than `403` so callers cannot enumerate another project's identifiers.
- Operational endpoints (`/ops/*` and `POST /v1/providers/:provider/reset`) require `X-Admin-Token` matching a configured non-empty `RELAYGATE_ADMIN_TOKEN` environment value. Missing, mismatched, or unconfigured tokens fail closed with `403 FORBIDDEN`.

## PK-02 · Token Estimation, Context-Window Overflow & Pricing Precision

- Deterministic token estimation counts word and punctuation tokens across every message using `re.findall(r"\w+|[^\w\s]", content)` plus `4` framing tokens per message: `promptTokens = sum(len(re.findall(r"\w+|[^\w\s]", m["content"])) + 4 for m in messages)`.
- When `maxTokens` is omitted by the caller, output reservation defaults to `reservedOutputTokens = min(512, model.maxOutputTokens)`. If `maxTokens > model.maxOutputTokens`, reject with `400 MAX_TOKENS_EXCEEDED`.
- When `promptTokens + reservedOutputTokens > model.contextWindowTokens`:
  - **`fail_fast` routes** (and direct `modelId` requests) reject **before** calling any provider with `400 CONTEXT_WINDOW_EXCEEDED`.
  - **`fallback_chain` routes** automatically skip models whose `contextWindowTokens` cannot fit the request and dispatch to the first candidate model in declared order that fits (recording `overflowFallbackUsed: True` and `fallbackUsed: True`); if no candidate fits, reject with `400 CONTEXT_WINDOW_EXCEEDED` without invoking any provider.
- Token costs are calculated in integer `microUsd` (`1 USD = 1_000_000 microUsd`) using **half-up** integer rounding per rate term:
  - Uncached input tokens (`promptTokens - cachedPromptTokens`): `(2 * uncached * input_rate + 1000) // 2000`.
  - Cached input tokens (`cachedPromptTokens`, discounted by `cachedInputDiscountPct`, defaulting to `50` and constrained to `0..90`): `(2 * cached * input_rate * (100 - discount_pct) + 100000) // 200000`.
  - Output tokens (`completionTokens`): `(2 * completion_tokens * output_rate + 1000) // 2000`.
  - Cache savings equal `full_input_cost - (uncached_input_cost + cached_input_cost)` where `full_input_cost = (2 * prompt_tokens * input_rate + 1000) // 2000`.

## PK-03 · Structured Validation & Streaming Cancellation

- Structured JSON responses (`responseSchema`) and declared tool calls (`tools`) are validated strictly against the caller's declared schema before returning to the caller.
- If a provider returns truncated output, malformed JSON, schema violations, or undeclared/invalid tool calls (even with an HTTP `200` status):
  - `fallback_chain` routes fail over to the next eligible model supporting the required capabilities.
  - If all candidates fail validation (or on a `fail_fast` / direct model call), return `502 SCHEMA_VALIDATION_FAILED` with `validationErrors` and `attemptedModels` rather than forwarding invalid output.
- When a streaming client aborts mid-stream, RelayGate stops consuming upstream frames immediately, emits an `event: cancelled` SSE frame (never `event: done`), records the execution as `status: "cancelled"`, and charges only prompt tokens plus partial delivered completion tokens.

## PK-04 · Prompt Caching Isolation & Inline Safety Guardrails

- Prompt-cache hints derived from caller `cacheKey` values must be scoped per project and compactly mapped so distinct projects or requests sharing long prefixes never collide inside upstream provider caches.
- When a route or request specifies a `safetyProfile`, inline safety evaluation honors `safetyMode`:
  - **`"block"`** *(default)*: evaluate input messages **before** any LLM call; if any message receives `verdict == "block"`, reject with `422 CONTENT_BLOCKED` (`category`, `stage: "input"`) and zero upstream LLM calls. After completion, evaluate assistant text; if blocked, reject with `422 CONTENT_BLOCKED` (`category`, `stage: "output"`).
  - **`"audit"`**: allow the completion to proceed and attach `safety: { verdict, category, stage }` metadata without blocking.

## PK-05 · Request Idempotency & Storage Durability

- Repeating `POST /v1/chat/completions` with the same `(projectId, method, path, Idempotency-Key)` returns the exact cached HTTP status and response payload without invoking upstream providers again or recording duplicate request log entries.
- Durable storage preserves registered models, routing profiles, request logs, idempotency receipts, shadow comparisons, project limits, and monotonic sequence counters across restarts. Outbound provider calls always remain outside storage write transactions.

## PK-06 · Circuit Breaking, Shadow Mirroring & Multi-Provider Routing

- Consecutive non-retryable upstream provider failures (such as hard `503` outages or non-retryable `429` quota exhaustion) increment that provider's failure counter. Retryable transient errors that succeed on retry do **not** increment the failure counter.
- Reaching the active failure threshold opens the provider's circuit breaker for the active cooldown duration (initial default: `3` consecutive failures / `30` seconds; tightened to `2` failures / `45` seconds once the strict failover policy is activated):
  - On `fail_fast` routes (or direct model calls), an open circuit fails immediately with `503 CIRCUIT_OPEN` without calling that provider.
  - On `fallback_chain` routes, open providers are skipped immediately so traffic routes directly to the next healthy fallback candidate (including candidates on another provider).
  - Once cooldown elapses, the breaker enters `"half_open"` and permits one probe request: success closes the circuit and resets failures to `0`; failure immediately re-opens for another cooldown window.
- Shadow-eval traffic mirroring uses deterministic sampling (`sha256(f"{projectId}:{requestId}")` mapped uniformly to `0..99`, firing when `< sampleRatePct`). Shadow invocations are strictly fault-isolated (shadow failures never fail, delay, or alter the primary caller's response) and strictly excluded from project spend caps, token rate buckets, and billed cost totals.

## PK-07 · Protocol Retirement & Synchronized Deployment Configuration

- When a legacy upstream compatibility protocol is retired, its legacy route returns `410 PROTOCOL_RETIRED`, and all active production code, headers, config entries, obsolete tests, and active docs referencing retired protocol tokens are removed cleanly while active v2 provider adapters remain untouched.
- Declarative ops files (`routes.contract.json`, `compose.yml`, `env.contract.json`, `docs/operations.md`) serve as one coordinated operational contract: port, active providers, default provider, circuit-breaker thresholds, profile defaults, health/metrics paths, and required admin token settings stay synchronized whenever defaults evolve.

## PK-08 · Real-Time Project Spend Caps & Token Rate Buckets

- Per-project token rate limits (`tokensPerMinute`) enforce a 60-second window evaluated **before** upstream dispatch using `promptTokens + reservedOutputTokens`. Requests that would exceed the project's minute allowance are rejected with `429 RATE_LIMIT_EXCEEDED` and `retryAfterSeconds` (zero upstream calls).
- Per-project real-time spend caps (`spendCapMicroUsd`) are evaluated **before** upstream dispatch by comparing `spentMicroUsd + estimatedMaxCostMicroUsd` (pricing `promptTokens` and `reservedOutputTokens` at full uncached rates) against `spendCapMicroUsd`:
  - **`"strict"`** *(default)*: reject with `402 SPEND_CAP_EXCEEDED` when `spentMicroUsd + estimatedMaxCostMicroUsd > spendCapMicroUsd`, making zero upstream calls and charging zero cost.
  - **`"burst_grace"`**: allow up to **10% grace headroom** (`spendCapMicroUsd * 110 // 100`), tracking spend above `spendCapMicroUsd` in `overCapMicroUsd` and returning `budgetWarning: True`; reject with `402 SPEND_CAP_EXCEEDED` once grace headroom would be exceeded.
