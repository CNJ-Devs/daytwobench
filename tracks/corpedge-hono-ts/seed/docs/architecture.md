# CorpEdge Architecture Overview

CorpEdge extends upstream `hono@5.0.3` with an enterprise gateway layer located in `src/enterprise/`.

## Rate Limiting

- Default tenant rate quota is 600 requests per minute across all enterprise routes.
- Counters are maintained per tenant and per billing period.

## Upstream Compatibility

- Core Hono routing, error handling, and standard middlewares remain unmodified.
