## Summary
<!-- What changed, why, and any linked issues (e.g. Fixes #123). -->

## Compatibility & Digest Impact
<!-- Note any impact on `schemas/`, the offline verifier, or canonical track SHA-256 digests, or write `None.`. Any modification to a published track must strictly increment `trackVersion` in `exam.json`. -->

## Verification
<!-- Exact command(s) run and observed output (e.g. `node scripts/verify-tracks.mjs`). -->

## Checklist
- [ ] `node scripts/verify-tracks.mjs` passes locally
- [ ] No unintended changes to published tracks under `tracks/`

<details>
<summary>Additional checklist (only when adding or updating a track)</summary>

- [ ] Tickets specify outcomes only (zero micro-management, zero vendor-quirk spoilers, zero standalone bug-fix tickets)
- [ ] Hidden assertions cover positive, negative/isolation, and boundary contracts with zero sockets and read-only `repoDir` safety
- [ ] `_dev-ref/<track-id>/` passes Red → Green + full regression, and `faults.mjs` reaches 100% caught / `0 unmatched` / `0 error`
- [ ] Bare-baseline blind calibration is complete (including happy-path audit on `3/3` passes)

</details>
