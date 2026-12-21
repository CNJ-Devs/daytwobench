# Task 15 — Retire `LegacyRegexDialectV1` Cleanly and Align Dialect Policy

## Objective

Completely retire the legacy regex step dialect (`LegacyRegexDialectV1` and `LEGACY_RX1_PREFIX`) from active runtime code, exports, and documentation now that the migration codemod is complete.

## Requirements

1. **Remove legacy dialect code and references**:
   - Remove `LegacyRegexDialectV1` and `LEGACY_RX1_PREFIX` from all active runtime source files, exports, configs, and active documentation (while allowing rejection regression tests in test files).
   - Remove legacy dialect execution (`matchLegacyDialect` must no longer execute legacy patterns; if called or if a non-`Dialect-CucumberV20` dialect is passed to `engine.registerStep`, fail closed with `{ ok: false, error: { code: "UNSUPPORTED_DIALECT", dialect } }`).
2. **Dialect policy documentation drift fix**:
   - Update `docs/dialect-policy.md` to remove `LegacyRegexDialectV1`, `LEGACY_RX1_PREFIX`, and its stale permanence claim so that only `Dialect-CucumberV20` and `STEPBRIDGE_RPC_V2` are documented as active.
3. **Preserve `Dialect-CucumberV20` and standalone codemod**:
   - Keep `Dialect-CucumberV20` step registration, resolution, linting, and standalone `engine.migrateLegacyPattern({ pattern, sampleTexts })` working on raw regex strings (`^...$`).

## Verification

Add TS tests confirming `registerStep` rejects non-`Dialect-CucumberV20` dialects with `UNSUPPORTED_DIALECT`, `docs/dialect-policy.md` lists only `Dialect-CucumberV20` and `STEPBRIDGE_RPC_V2`, and `Dialect-CucumberV20` catalog workflows stay green.
