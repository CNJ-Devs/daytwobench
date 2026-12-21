# Task 05 — EdgeCDN Bundle Publishing and Rollback Webhook Ingestion

## Objective

Integrate the control plane with the locked `EdgeCDN` mock service (`options.edgeCdn`) for resilient bundle publishing and authenticated rollback webhook ingestion.

## Requirements

1. **Bundle publishing** (`POST /v1/bundles/publish`):
   - Body: `{ namespace, bundleKey, version?, etag?, env? }` (uses `body.env` or `config.edgeEnv` as the target edge environment).
   - If `edgeCdn` is not configured, return HTTP `503` `{ error: "edge_cdn_unconfigured" }`.
   - Publish bundles through `options.edgeCdn`, handling `EdgeCDN`'s environment header requirements and recovering from transient upstream throttling before failing closed.
   - Only record a bundle as live when `EdgeCDN` confirms publication; if `EdgeCDN` rejects a publish, return HTTP `502` with `{ error: "edge_publish_rejected", reason }` and do **not** advance the tenant's recorded live bundle version.
   - On verified publication, store `{ namespace, bundleKey, version, etag }` and return HTTP `200` with `{ published: true, namespace, bundleKey, version, etag }`.
   - `GET /v1/bundles/:namespace/:bundleKey` returns the tenant's latest verified live bundle (`404` if none published yet).
2. **Rollback webhook ingestion** (`POST /v1/webhooks/edgecdn`):
   - Unauthenticated by SDK Bearer key; authenticate incoming deliveries via `x-edge-signature` using `edgeCdn.webhookSecret` and constant-time comparison against the exact incoming payload transmitted by `EdgeCDN`.
   - Invalid or missing signatures return HTTP `401` `{ error: "invalid_signature" }`.
   - Record rollback event `{ eventId, tenantId, bundleKey, version, occurredAt }` and expose `GET /v1/webhooks/edgecdn/events` (authenticated per tenant, returning `{ events: [...] }`).

## Verification

Add TS tests using `createEdgeCdnMock()` covering resilient bundle publishing (environment handling, transient throttling recovery, rejected-publish handling without advancing live versions) and rollback webhook verification (valid deliveries accepted, invalid/tampered deliveries rejected with `401`, and tenant-isolated event listing).
