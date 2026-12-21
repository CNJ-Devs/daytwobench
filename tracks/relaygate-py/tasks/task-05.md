# Resilient NovaLLM Integration and Prompt-Caching Hit Discounts

Harden RelayGate's integration with `mock_services/nova_llm.py` (`providers["nova"]`) and add prompt-caching input discount accounting. Do not modify `mock_services/nova_llm.py`.

## Requirements

- **Upstream resilience**:
  - Handle transient retryable upstream rate-limit rejections smoothly via bounded retry so callers receive `200` transparently, while non-retryable quota or outage failures never retry blindly and immediately follow route failover (`fallback_chain`) or fail fast (`fail_fast` -> `502 PROVIDER_UNAVAILABLE`).
  - Read optional `NOVA_PROFILE` from `env` (defaulting to `"standard"`) and send `X-Nova-Profile` safely regardless of input casing in `env`.
- **Prompt caching isolation & discount pricing**:
  - Accept optional `cacheKey` (string) as well as optional `promptTokens`, `cachedPromptTokens`, and `completionTokens` overrides on `POST /v1/chat/completions`, forwarding the optional token overrides to `NovaLLM` when present and propagating a cache hint header so:
    - Repeated requests for the same `(projectId, cacheKey)` achieve cache hits cleanly.
    - Distinct projects or distinct `cacheKey` values sharing long prefixes **never** collide or leak cached responses across callers.
  - When upstream `usage.cachedPromptTokens > 0`, compute input cost using the model's `cachedInputDiscountPct` (default `50`, configured in `POST /v1/models`) and half-up integer rounding per company pricing policy.
  - Return `{ uncachedInputCostMicroUsd, cachedInputCostMicroUsd, inputCostMicroUsd, outputCostMicroUsd, costMicroUsd, cacheSavingsMicroUsd, cacheHit }` in `POST /v1/chat/completions` responses (keeping `costMicroUsd` identical to uncached pricing when `cachedPromptTokens == 0`).
