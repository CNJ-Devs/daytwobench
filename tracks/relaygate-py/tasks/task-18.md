# Cost-Attribution and Provider Efficiency Compliance Report

Expose a time-windowed cost-attribution and provider efficiency feed summarizing spend, prompt-cache savings, fallbacks, and safety outcomes per project.

## Requirements

- **Attribution report**: `GET /v1/reports/attribution?from=<ISO-8601>&to=<ISO-8601>` (project-scoped).
  - Require valid ISO-8601 UTC timestamps for `from` and `to` with `from <= to` (`400 INVALID_TIME_RANGE` otherwise).
  - Aggregate only the requesting project's primary request execution logs whose `createdAt` falls inclusively within `[from, to]`, and count shadow-eval comparisons in `[from, to]` separately under `shadowEvaluations` (never adding shadow cost to billed totals).
  - Return `200` with:
    ```json
    {
      "projectId": "...",
      "from": "...",
      "to": "...",
      "totalRequests": 0,
      "completedRequests": 0,
      "cancelledRequests": 0,
      "blockedRequests": 0,
      "failedRequests": 0,
      "totalCostMicroUsd": 0,
      "cacheSavingsMicroUsd": 0,
      "overCapMicroUsd": 0,
      "shadowEvaluations": 0,
      "byProvider": {},
      "byModel": {},
      "byRoute": {}
    }
    ```
    where:
    - `byProvider[provider]` contains `{ requests, promptTokens, cachedPromptTokens, completionTokens, costMicroUsd, fallbackCount }`
    - `byModel[modelId]` contains `{ requests, promptTokens, cachedPromptTokens, completionTokens, costMicroUsd }`
    - `byRoute[routeId]` contains `{ requests, costMicroUsd, fallbackCount }` (for requests dispatched via a named `routeId`).
