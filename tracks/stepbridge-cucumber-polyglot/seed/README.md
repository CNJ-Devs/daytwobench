# StepBridge

Cross-language Cucumber Expressions compiler, conformance engine, and step-definition catalog built on `cucumber/cucumber-expressions@v20.2.0` (MIT License, see `UPSTREAM_LICENSE`) with zero external runtime dependencies.

## Structure

- `javascript/src/` — Upstream TypeScript `cucumber-expressions@20.2.0` library (21 modules).
- `python/src/cucumber_expressions/` — Upstream Python `cucumber-expressions@20.2.0` library (17 modules).
- `packages/stepbridge-ts/` — TypeScript compiler facade, step catalog, custom parameter registry, and `stdio` JSON-RPC client.
- `services/py-worker/` — Python 3.10+ stdlib worker exposing `cucumber_expressions` over newline-delimited `stdio` JSON-RPC 2.0.
- `contracts/` — Shared JSON-RPC protocol specification and 24 verified upstream conformance cases.
- `mock_services/` — Locked in-process external doubles (`spec_source.ts` and `policy_feed.ts`). Do not modify.
- `scripts/` — Locked runtime helpers (`ts-resolve.mjs`, `py-run.mjs`). Do not modify.
- `docs/` — Architecture, conformance, and dialect lifecycle documentation.
- `tests/ts/` and `tests/py/` — TypeScript (`node --test`) and Python (`unittest`) test suites.

## Verification

```bash
node --disable-warning=ExperimentalWarning --experimental-transform-types --import ./scripts/ts-resolve.mjs --test tests/ts/*.test.ts
node scripts/py-run.mjs -m unittest discover -s tests/py -p "test_*.py"
```
