# Task 02 — Evaluator Targeting Rule Operators and Prerequisite Flags

## Objective

Extend the Python evaluator and shared contracts (`contracts/flag-schema.json`, `contracts/rpc-protocol.json`) to support richer targeting operators and prerequisite flag checks.

## Requirements

1. **Additional operators** supported by the Python evaluator and reflected in `schema_info` and `contracts/flag-schema.json`:
   - `eq` (existing equality)
   - `in` (actual value is a member of expected list)
   - `gte` (numeric `>=`; non-numeric returns `False`)
   - `lte` (numeric `<=`; non-numeric returns `False`)
   - `regex` (regex search using Python `re.search`; invalid pattern returns `False`)
   - `semver_gte` (compare `MAJOR.MINOR.PATCH` tuples numerically; invalid semver returns `False`)
2. **Prerequisite flags**:
   - Support `flag.prerequisites`: list of `{ "flagKey": string, "variation": any }`.
   - When evaluating a flag with `allFlags` supplied over JSON-RPC (and pass tenant flags as `allFlags` from `POST /v1/evaluate` in the control plane):
     - If any prerequisite is missing, disabled, or evaluates to a different variation than required, return `{ flagKey, variation: defaultVariation, reason: "prerequisite_failed", bucket: None }`.
     - Guard against circular prerequisites by returning `{ flagKey, variation: defaultVariation, reason: "prerequisite_cycle", bucket: None }`.

## Verification

Add Python unit tests for all 6 operators, prerequisite pass/fail, and cycles, plus a TypeScript integration test calling `POST /v1/evaluate` with prerequisites over `stdio` JSON-RPC.
