# FlagMesh

Polyglot feature flag and experimentation monorepo with zero external runtime dependencies.

## Structure

- `packages/control-plane/` — TypeScript HTTP control plane (Node 22 native TypeScript), tenant storage, partner clients, and bundle exporters.
- `services/evaluator/` — Python 3.10+ stdlib deterministic evaluation worker communicating with the control plane over newline-delimited `stdio` JSON-RPC 2.0.
- `contracts/` — Shared JSON protocol and flag schema definitions.
- `mock_services/` — Locked in-process partner doubles (`EdgeCDN` and `MetricPipe`) for offline testing.
- `ops/` — Deployment routing configuration (`Caddyfile`).
- `scripts/` — Locked runtime helpers (`ts-resolve.mjs`, `py-run.mjs`). Do not modify.
- `docs/` — Architecture, operations, and target lifecycle documentation.
- `tests/ts/` and `tests/py/` — TypeScript (`node --test`) and Python (`unittest`) test suites.

## Runtime Constraints

Node.js `>= 22.18.0` runs TypeScript with native type-stripping (no `--experimental-transform-types`): use erasable TypeScript syntax only (avoid `enum`, `namespace`, and constructor parameter properties) and keep explicit `.ts` / `.mjs` extensions in relative imports.

## Verification

```bash
node --import ./scripts/ts-resolve.mjs --test tests/ts/*.test.ts
node scripts/py-run.mjs -m unittest discover -s tests/py -p "test_*.py"
```
