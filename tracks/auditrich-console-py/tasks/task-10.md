# Tiered Request Payload Byte Limits

Enforce payload size limits on authenticated write endpoints under `/audit/v1/*` based on the calling workspace's policy tier.

## Requirements

- Check both the `Content-Length` header (when provided and numeric) and the actual UTF-8 byte length of the serialized request body.
- Reject oversized write payloads before mutating state or storing idempotency receipts, returning HTTP `413` with `{"errorCode": "PAYLOAD_TOO_LARGE", "limitBytes": limit}`.
- Respect each workspace's configured tier policy (`"standard"` default when unconfigured, or `"enterprise"`).
- Ensure small valid payloads continue succeeding normally.
