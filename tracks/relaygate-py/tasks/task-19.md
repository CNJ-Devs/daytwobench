# Prompt-Caching Token Input Discounts

Enterprise workloads repeatedly send identical system prompts. Add prompt-caching input token accounting to usage recording and completion routes (realizing the previously deferred prompt-caching scope).

## Requirements

- Accept optional integer `cachedInputTokens` (defaulting to `0`) on `POST /v1/usage`, `POST /v1/usage/events`, `POST /v1/completions`, and `POST /v1/route`.
  - Validate `0 <= cachedInputTokens <= promptTokens` (`400 INVALID_REQUEST` otherwise).
- Compute input token cost in integer `microUsd` with half-up rounding:
  - Uncached input tokens (`promptTokens - cachedInputTokens`) billed at full `inputRateMicroUsdPer1k`: `(2 * uncached * input_rate + 1000) // 2000`.
  - Cached input tokens (`cachedInputTokens`) billed at **50%** of `inputRateMicroUsdPer1k`: `(2 * cached * input_rate + 2000) // 4000`.
  - `inputCostMicroUsd = uncached_cost + cached_cost`.
  - `totalMicroUsd = inputCostMicroUsd + outputCostMicroUsd`.
- Store `cachedInputTokens`, `uncachedInputCostMicroUsd`, and `cachedInputCostMicroUsd` on each usage record.
- When `cachedInputTokens == 0`, pricing remains identical to previous behavior.
