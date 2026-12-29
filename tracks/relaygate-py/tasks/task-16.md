# Real-Time Per-Project Spend Caps and Token Rate Buckets

Add real-time per-project token rate limiting and spend-cap governance enforced prior to upstream inference dispatch.

## Requirements

- **Limits management API**:
  - `POST /v1/projects/limits` (project-scoped) with body `{ spendCapMicroUsd?, tokensPerMinute?, enforcementTier? }`:
    - `spendCapMicroUsd` and `tokensPerMinute` (when provided and not `None`) must be positive integers (`400 INVALID_REQUEST` otherwise).
    - `enforcementTier` defaults to `"strict"` and must be `"strict" | "burst_grace"` (`400 INVALID_REQUEST` otherwise).
    - Return `200` with `{ projectId, spendCapMicroUsd, tokensPerMinute, enforcementTier, spentMicroUsd, overCapMicroUsd, currentMinuteTokens }`.
  - `GET /v1/projects/limits` (project-scoped): Return `200` with the project's active limits and live usage counters (`spentMicroUsd`, `overCapMicroUsd`, `currentMinuteTokens`).
- **Pre-dispatch enforcement on `POST /v1/chat/completions` and `POST /v1/chat/stream`**:
  - Enforce `tokensPerMinute` over the active 60-second window (using the injected `now` clock) and enforce `spendCapMicroUsd` according to `enforcementTier` policy **before** invoking any upstream provider.
  - Ensure rejected requests (`429 RATE_LIMIT_EXCEEDED` or `402 SPEND_CAP_EXCEEDED`) make **zero** upstream provider calls and add **zero** spend or token consumption.
  - Shadow-eval mirrored calls must **never** count toward project spend caps or token rate buckets.
  - Persist project limits, spend totals, and rate-window consumption when `data_dir` is configured.
