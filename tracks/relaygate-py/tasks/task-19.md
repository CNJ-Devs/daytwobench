# Deterministic Routing-Decision Replay and Compliance Audit Bundle

Add deterministic single-request routing-decision replay and a canonical SHA-256 verifiable compliance audit bundle over any project time window.

## Requirements

- **Single-request routing-decision replay**: `POST /v1/audit/replay-decision` (project-scoped) with body `{ requestId }`.
  - Look up the logged request for the requesting project (`404 NOT_FOUND` if missing or belonging to another project; `400 INVALID_REQUEST` if `requestId` is blank).
  - Deterministically re-evaluate the captured routing policy decision (candidate ordering, context-window fit, capability match, and half-up integer cost calculation) against the logged execution record.
  - Return `200` with:
    `{ requestId, projectId, reproducible, routeId, originalModelUsed, replayedPrimaryCandidate, attemptedModels, fallbackUsed, overflowFallbackUsed, schemaValidated, safety, costMicroUsd, recomputedCostMicroUsd, costMatches }`.
- **Canonical compliance audit bundle**: `GET /v1/audit/bundle?from=<ISO-8601>&to=<ISO-8601>` (project-scoped).
  - Validate `from` and `to` ISO-8601 timestamps with `from <= to` (`400 INVALID_TIME_RANGE` otherwise).
  - Build a deterministic payload object containing:
    - `projectId`, `from`, `to`
    - `activeProviders`: `["nova", "vertex"]`
    - `defaultProvider`: active runtime default provider
    - `records`: all primary project request logs in `[from, to]`, sorted lexicographically by `requestId`, each projected to `{ requestId, routeId, modelUsed, providerUsed, status, fallbackUsed, overflowFallbackUsed, schemaValidated, promptTokens, cachedPromptTokens, completionTokens, costMicroUsd, cacheSavingsMicroUsd }`
    - `totals`: `{ totalRequests, completedRequests, cancelledRequests, blockedRequests, failedRequests, totalCostMicroUsd, cacheSavingsMicroUsd }`
  - Compute `checksumSha256` as the lowercase hex SHA-256 digest of the canonical JSON serialization of that payload (keys sorted recursively, compact separators `(",", ":")`, UTF-8 encoded, excluding `checksumSha256` itself).
  - Return `200` with the payload fields plus `checksumSha256`.
