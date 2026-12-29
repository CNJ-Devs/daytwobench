# Tiered Request Payload Body Limits

Protect enterprise write endpoints from oversized JSON payloads based on the calling tenant's policy tier.

## Requirements

- Enforce request payload byte limits on `/corp/v1/*` write endpoints (`POST /corp/v1/dispatches/backfill`, `POST /corp/v1/partners/:slug/dispatch`, `POST /corp/v1/tenants/policies`).
- Check both the `Content-Length` header (when present) and the actual UTF-8 byte length of the request body.
- When a request exceeds the tenant's allowed byte limit, reject it with HTTP `413` and `{ errorCode: "PAYLOAD_TOO_LARGE", limitBytes }` without mutating state or storing an idempotency record.
- Respect each tenant's configured tier (`"standard"` default or `"enterprise"`).
