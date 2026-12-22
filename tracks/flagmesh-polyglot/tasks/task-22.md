# Task 22 — Cancel Deferred gRPC Streaming Scope and Expose Audit Event Feed

## Objective

Formally cancel the deferred gRPC streaming sync scope and replace it with a cursor-paginated JSON audit event feed.

## Requirements

1. **Cancel gRPC streaming sync**:
   - `GET /v1/stream/grpc` (and any `POST /v1/stream/grpc`) must return HTTP `404` `{ error: "grpc_stream_cancelled" }`.
   - Do not add any gRPC dependency or streaming server.
2. **Audit event feed**:
   - Append an immutable tenant-scoped audit event (`{ seq, id, type, resource, period?, payload, createdAt }`) whenever a flag is created or archived, an exposure is recorded or imported, a bundle is published (including approved breaking changes), or a period is frozen.
   - Recursively redact sensitive keys from every event `payload` before storing or returning it.
   - Add `GET /v1/audit/events?cursor=<seq>&limit=<n>` (authenticated, tenant-isolated):
     - Default `limit = 20`, max `limit = 100`.
     - `cursor` is exclusive (returns events with `seq > cursor`).
     - Return `{ events, nextCursor, hasMore }` where `nextCursor` is the last returned event's `seq` (or `null` when no more events exist).

## Verification

Add TS tests verifying `/v1/stream/grpc` returns `404`, audit events are recorded in order with redacted payloads, cursor pagination visits every event once without duplicates, and tenant isolation holds.
