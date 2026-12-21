# Deterministic Token Estimation and Context-Window Enforcement

Add pre-dispatch token estimation and context-window guardrails so oversized prompts are handled deterministically before invoking upstream LLM providers.

## Requirements

- **Token estimation endpoint**: `POST /v1/tokens/estimate` (project-scoped) with body `{ modelId, messages, maxTokens? }`.
  - Require `modelId` to exist for the project (`404 MODEL_NOT_FOUND`), `messages` to be a non-empty list of `{ role, content }` objects (`400 INVALID_REQUEST`), and optional `maxTokens` to be a positive integer (`400 INVALID_REQUEST`).
  - Compute deterministic `promptTokens`, `reservedOutputTokens`, `totalProjectedTokens = promptTokens + reservedOutputTokens`, `contextWindowTokens`, and `fitsContextWindow` according to company token-accounting policy.
  - Return `200` with `{ modelId, promptTokens, reservedOutputTokens, totalProjectedTokens, contextWindowTokens, fitsContextWindow }`.
- **Pre-dispatch enforcement on `POST /v1/chat/completions`**:
  - Validate `maxTokens <= model.maxOutputTokens` (`400 MAX_TOKENS_EXCEEDED` if exceeded).
  - Compute prompt tokens deterministically via the estimator (or use caller-supplied `promptTokens` when explicitly provided as a positive integer) and enforce context-window fit (`promptTokens + reservedOutputTokens <= model.contextWindowTokens`) **before** making any upstream provider call according to routing strategy overflow policy.
  - Include `overflowFallbackUsed` (boolean) in `POST /v1/chat/completions` responses.
  - Ensure rejected oversized requests make **zero** calls to upstream providers.
