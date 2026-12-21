# Task 13 — Catastrophic Backtracking and Regex Safety Guardrails

## Objective

Protect both the TypeScript and Python runtimes against catastrophic backtracking (ReDoS) hazards in custom parameter-type regex patterns and step regexes.

## Requirements

1. **Python worker regex safety RPC (`check_regex_safety`)**:
   - Add `check_regex_safety` (requiring `protocolVersion: 2`) to the Python worker and register it in `contracts/rpc-protocol.json`.
   - Accept `{ protocolVersion: 2, pattern }` and return `{ safe: boolean, hazards: Array<{ code, message }> }`.
2. **Cross-language regex safety analyzer (`engine.auditRegexSafety`)**:
   - Add `engine.auditRegexSafety({ pattern })` checking `pattern` in both TypeScript and Python (`parity: boolean`) and flagging:
     - `NESTED_QUANTIFIER`: quantified group containing an inner quantifier (e.g., `(a+)+`, `(\w+)*`, `(.+)+`, `(a{1,5})+`).
     - `OVERLAPPING_ALTERNATION_REPEAT`: repeated alternation with duplicate or prefix-overlapping branches (e.g., `(a|aa)+`, `(\w|\w+)+`, `(ab|a)+`).
     - `PATTERN_TOO_LONG`: regex pattern exceeding `256` characters.
   - Return `{ ok: true, safe, hazards, parity }`.
3. **Registration guardrail**:
   - Enforce regex safety inside `engine.registerParameterType`: reject any custom parameter type whose regex triggers a safety hazard with `{ ok: false, error: { code: "UNSAFE_REGEX", hazards, message } }` without storing the type.
   - Keep valid non-backtracking custom regexes (such as UUIDs, SemVer, ISO dates, and currency amounts) accepted cleanly.

## Verification

Add Python and TS tests verifying `check_regex_safety` and `auditRegexSafety` parity across `NESTED_QUANTIFIER`, `OVERLAPPING_ALTERNATION_REPEAT`, `PATTERN_TOO_LONG`, safe real-world regexes, and `registerParameterType` rejection (`UNSAFE_REGEX`).
