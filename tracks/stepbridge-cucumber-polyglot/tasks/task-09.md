# Task 09 — `SpecSource` External Suite Ingestion Integration

## Objective

Integrate the step catalog with the locked `SpecSource` external double (`options.specSource`) so remote feature-step suites are ingested reliably, completely, and securely.

## Requirements

1. **Suite synchronization (`engine.syncSpecSource`)**:
   - Add `engine.syncSpecSource({ suiteId, channel? })` (defaulting `channel` to `"stable"`).
   - Return `{ ok: false, error: { code: "SPEC_SOURCE_UNCONFIGURED", message } }` when `options.specSource` is not provided.
   - Forward the requested channel to `options.specSource` in the header format accepted by `SpecSource`.
   - Handle transient throttling or warming responses cleanly with bounded retries (up to 2 retries per page).
   - Verify the manifest HMAC-SHA256 signature header (`x-spec-signature`) over the exact transmitted manifest payload bytes using `specSource.manifestSecret` and constant-time comparison; reject missing or invalid signatures with `{ ok: false, error: { code: "INVALID_MANIFEST_SIGNATURE" } }` without mutating the catalog.
   - Treat any unverified or rejected manifest response from `SpecSource` — regardless of transport status — as a failure returning `{ ok: false, error: { code: "SPEC_SOURCE_REJECTED", reason } }` without ingesting any steps.
   - Paginate completely across multi-page suites using safe page sizes so every step in large suites is ingested with zero silent truncation.
   - Upsert ingested steps idempotently into the catalog and return `{ ok: true, suiteId, pagesFetched, importedCount, stepIds }` (`stepIds` sorted lexicographically).
   - Return `{ ok: false, error: { code: "SUITE_NOT_FOUND", suiteId } }` if `SpecSource` reports the suite does not exist.

## Verification

Add TS tests using `createSpecSourceMock()` verifying unconfigured handling, channel header formatting, transient retry handling, rejected-manifest fail-closed protection, signature verification, and complete multi-page ingestion without silent truncation.
