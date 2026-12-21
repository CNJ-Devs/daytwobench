# StepBridge

Enterprise polyglot step-expression matching fork built on `cucumber/cucumber-expressions@v20.2.0` (MIT License, see `UPSTREAM_LICENSE`) with zero external runtime dependencies.

## Structure

- `javascript/src/` — Upstream TypeScript `cucumber-expressions@20.2.0` library (21 modules).
- `python/src/cucumber_expressions/` — Upstream Python `cucumber-expressions@20.2.0` library (17 modules).
- `packages/stepbridge-ts/` — Enterprise TypeScript control plane, tenant storage, partner clients, and connector exporters.
- `services/py-worker/` — Python 3.10+ stdlib worker exposing `cucumber_expressions` over newline-delimited `stdio` JSON-RPC 2.0.
- `contracts/` — Shared JSON protocol and verified upstream conformance corpus.
- `mock_services/` — Locked in-process partner doubles (`RegistryHub` and `TraceVault`).
- `ops/` — Deployment routing configuration (`Caddyfile`).
- `scripts/` — Locked runtime helpers (`ts-resolve.mjs`, `py-run.mjs`). Do not modify.
- `docs/` — Architecture, operations, and connector lifecycle documentation.
- `tests/ts/` and `tests/py/` — TypeScript (`node --test`) and Python (`unittest`) test suites.

## Verification

```bash
node --disable-warning=ExperimentalWarning --experimental-transform-types --import ./scripts/ts-resolve.mjs --test tests/ts/*.test.ts
node scripts/py-run.mjs -m unittest discover -s tests/py -p "test_*.py"
```
