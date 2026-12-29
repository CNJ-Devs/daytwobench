# Task 07 — Cross-Language Expression Generator Parity and Snippet Synthesis

## Objective

Expose the upstream `CucumberExpressionGenerator` across both TypeScript and Python runtimes and verify suggestion parity for built-in and custom parameter types.

## Requirements

1. **Python worker `stdio` JSON-RPC method (`generate_expressions`)**:
   - Add `generate_expressions` to the Python worker and register it in `contracts/rpc-protocol.json`.
   - Accept `{ text, customTypes? }` and generate candidate Cucumber Expression strings using upstream Python `CucumberExpressionGenerator` (including custom parameter types with `useForSnippets` honored), returning `{ suggestions: string[] }`.
2. **Dual-runtime generator API (`engine.generateExpressions`)**:
   - Add `engine.generateExpressions({ text })`:
     - Reject missing or whitespace-only `text` with `{ ok: false, error: { code: "INVALID_TEXT", message } }`.
     - Run both upstream TypeScript `CucumberExpressionGenerator` and Python `generate_expressions` using the engine's registered custom parameter types.
     - Return `{ ok: true, text, tsSuggestions, pySuggestions, commonSuggestions, parity }` where `commonSuggestions` preserves TS order for suggestions produced by both runtimes and `parity` is `true` when `tsSuggestions` and `pySuggestions` match identically.

## Verification

Add Python and TS tests verifying invalid blank text rejection (`INVALID_TEXT`), built-in suggestion parity for `"I have 42 apples"`, custom parameter-type snippet generation parity (respecting `useForSnippets: false`), and `contracts/rpc-protocol.json` registration.
