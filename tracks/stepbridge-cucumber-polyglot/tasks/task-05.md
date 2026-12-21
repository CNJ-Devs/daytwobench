# Task 05 — `RegistryHub` Pack Sync and Deprecation Webhook Ingestion

## Objective

Integrate the control plane with the locked `RegistryHub` mock service (`options.registryHub`) for resilient pack synchronization and authenticated deprecation webhook ingestion.

## Requirements

1. **Pack sync** (`POST /v1/packs/sync`):
   - Authenticated; accepts `{ namespace, packKey, revision?, env? }`.
   - Return HTTP `503` `{ error: "registry_hub_unconfigured" }` if `options.registryHub` is not configured.
   - Forward the effective environment (`body.env` or `config.registryEnv`) via `X-Registry-Env` in the format accepted by `RegistryHub`.
   - Handle transient throttling / warm-up responses from `RegistryHub` cleanly with bounded retries (up to 2 retries).
   - Treat any rejected sync outcome from `RegistryHub` — regardless of HTTP transport status — as a failure: return HTTP `502` `{ error: "registry_sync_rejected", reason }` and **never** record or advance the tenant's active pack revision.
   - Only when `RegistryHub` confirms the pack is actively synced, record `{ namespace, packKey, revision }` for the tenant and return HTTP `200` `{ synced: true, namespace, packKey, revision }`.
   - `GET /v1/packs/:namespace/:packKey` (authenticated, tenant-isolated) returns the tenant's latest verified active pack (`404` `{ error: "not_found" }` if none synced).
2. **Deprecation webhook ingestion** (`POST /v1/webhooks/registryhub`):
   - Unauthenticated by API Bearer key; authenticated by verifying the `x-registry-signature` HMAC-SHA256 digest over the exact transmitted webhook payload bytes using `registryHub.webhookSecret` and constant-time comparison.
   - Missing or invalid signatures must return HTTP `401` `{ error: "invalid_signature" }` without recording the event.
   - Record accepted events (`{ eventId, tenantId, packKey, revision, occurredAt }`) and expose `GET /v1/webhooks/registryhub/events` (authenticated, tenant-isolated, returning `{ events: [...] }`).

## Verification

Add TS tests using `createRegistryHubMock()` verifying resilient pack synchronization (environment formatting, transient retries, and rejected-sync handling without advancing live revisions) and webhook signature verification (accepting authentic signed deliveries while rejecting invalid or re-formatted signatures with `401`, with tenant-isolated event listing).
