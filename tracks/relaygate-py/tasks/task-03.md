# Tiered Completion Fallback Routing Policy

Add a completion routing endpoint that dispatches tenant prompts using the tenant's configured routing policy and tier.

## Requirements

- **Route completion**: `POST /v1/route` (tenant-scoped) with body `{ period, prompt, requestId, promptTokens?, completionTokens? }`.
  - Require a configured tenant policy (`404 POLICY_NOT_FOUND` if unset), valid `YYYY-MM` `period` (`400 INVALID_PERIOD`), and non-empty `prompt` and `requestId` (`400 INVALID_REQUEST`).
  - Reject closed periods with `409 PERIOD_CLOSED`.
  - Use `providers["nova"]` (from `create_app(providers=...)`, defaulting to `create_nova_mock()`) to execute completion requests against the policy's `primaryModel` (and `fallbackModels` according to tier policy).
  - Record usage for the winning model and return `200` with `{ record, completion, modelUsed, fallbackUsed, attemptedModels }`.
  - Handle non-retryable provider outages (e.g., HTTP `503`) according to tenant tier policy.
