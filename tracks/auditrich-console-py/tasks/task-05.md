# VaultPolicy Revocation Webhook Ingestion

Add webhook ingestion for real-time token revocation and reinstatement events from `VaultPolicy`.

## Requirements

- Add `POST /audit/v1/webhooks/vault` (public endpoint; does **not** require `Authorization` or `X-Workspace-Id`).
- Verify `X-Vault-Signature` against `vault.webhook_secret` using HMAC-SHA256 over the exact `rawBody` string (falling back to serialized `body` only when `rawBody` is absent). Reject invalid/missing signatures with `401 {"errorCode": "INVALID_SIGNATURE"}`.
- Deduplicate repeated `eventId` deliveries (`200 {"accepted": True, "duplicate": True}`).
- Track monotonic `revocationVersion` per `(workspaceId, sub)`:
  - Ignore stale out-of-order events whose `revocationVersion` is lower than a previously applied version (`200 {"accepted": True, "duplicate": False, "ignored": True}`).
  - Apply `token.revoked` (subsequent `/audit/v1/*` requests for that `(workspaceId, sub)` return `401 {"errorCode": "TOKEN_REVOKED"}`) and `token.reinstated` (clears revocation only when version is strictly higher or equal to the latest recorded version).
- Return `200 {"accepted": True, "duplicate": False}` for newly applied events.
