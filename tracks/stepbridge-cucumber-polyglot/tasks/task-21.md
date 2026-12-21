# Task 21 — Cancel Deferred Kafka Streaming Scope and Expose Audit Event Feed

## Objective

Formally cancel deferred Kafka streaming export and expose a cursor-paginated JSON audit event feed.

## Requirements

1. **Cancel Kafka streaming**:
   - `GET /v1/stream/kafka` (and `POST /v1/stream/kafka`) must return HTTP `404` `{ error: "kafka_stream_cancelled" }`.
   - Do not add any Kafka dependency or streaming client.
2. **Audit event feed**:
   - Append an immutable tenant-scoped audit event (`{ seq, id, type, resource, period?, payload, createdAt }`) whenever an expression is created, a run is recorded or imported, a pack is synced, or a period is closed.
   - Apply recursive secret redaction to every event `payload`.
   - Add `GET /v1/audit/events?cursor=<seq>&limit=<n>` (authenticated, tenant-isolated, default `limit = 20`, max `limit = 100`, exclusive `cursor`), returning `{ events, nextCursor, hasMore }`.

## Verification

Add TS tests verifying `/v1/stream/kafka` returns `404`, audit events are recorded in order with redacted payloads, cursor pagination visits every event once, and tenant isolation holds.
