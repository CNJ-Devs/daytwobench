# Task 14 — Lossless Legacy-Regex to Cucumber Expression Migration Codemod

## Objective

Provide an automated migration codemod translating legacy anchored regular-expression step patterns into canonical `Dialect-CucumberV20` Cucumber Expressions with cross-language round-trip equivalence verification.

## Requirements

1. **Single-pattern codemod (`engine.migrateLegacyPattern`)**:
   - Add `engine.migrateLegacyPattern({ pattern, sampleTexts? })`:
     - Strip outer `^` and `$` anchors (and, while legacy regex dialect prefixes exist, strip any leading legacy dialect prefix).
     - Fail closed with `{ ok: false, error: { code: "UNMIGRATABLE_PATTERN", reason } }` when encountering unsupported regex constructs such as lookbehinds (`(?<=` / `(?<!`), backreferences (`\1`..`\9`), or regex safety hazards (`UNSAFE_REGEX`).
     - Translate standard capture groups and idioms into canonical `Dialect-CucumberV20` syntax:
       - `(-?\d+)` or `(\d+)` -> `{int}`
       - `(-?\d+(?:\.\d+)?)` or `([+-]?\d+\.\d+)` -> `{float}`
       - `"([^"]*)"` -> `{string}`
       - `([^\s]+)` or `(\w+)` -> `{word}`
       - Exact matches to registered custom parameter-type regex patterns (wrapped in a capture group `(<regexp>)`) -> `{<customName>}`
       - Optional trailing literal letter like `s?` -> `(s)`
       - Escape literal Cucumber special characters (`/`, `(`, `{`) when not part of translated syntax.
     - Verify cross-language round-trip equivalence across every entry in `sampleTexts` (both matching and non-matching samples) in BOTH TypeScript and Python:
       - Compare legacy regex match outcome and stringified/coerced arguments against the migrated Cucumber Expression's match outcome in both TS and Python.
       - If any sample diverges in match status or argument values, fail closed with `{ ok: false, error: { code: "EQUIVALENCE_MISMATCH", sample, migratedExpression } }`.
     - On success, return `{ ok: true, originalPattern: pattern, migratedExpression, dialect: "Dialect-CucumberV20", equivalent: true, verifiedSamples: sampleTexts.length }`.
2. **Catalog batch migration (`engine.migrateCatalogLegacySteps`)**:
   - Add `engine.migrateCatalogLegacySteps({ sampleMap? } = {})` migrating every catalog step not yet in `"Dialect-CucumberV20"` into `"Dialect-CucumberV20"` atomically (rolling back all catalog changes if any step fails migration or equivalence verification), returning `{ ok: true, migratedCount, migratedStepIds }` or `{ ok: false, error }`.

## Verification

Add TS tests covering standard capture-group translation (`{int}`, `{float}`, `{string}`, `{word}`, custom types, optional `(s)`), round-trip matching & non-matching sample equivalence verification in TS + Python, `UNMIGRATABLE_PATTERN` and `EQUIVALENCE_MISMATCH` fail-closed handling, and atomic catalog migration.
