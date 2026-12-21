# Onboard `Rich-JSONL` Structured Report Exporter

Onboard the `Rich-JSONL` exporter to emit machine-readable newline-delimited JSON records alongside rendered Rich section text.

## Requirements

- Add `fmt="jsonl"` (exporter display name `"Rich-JSONL"`) to `engine.export_report(spec, fmt, options=None)`:
  - Support option `jsonl_include_ansi: bool = False` (reject non-boolean values with `ReportError("INVALID_EXPORT_OPTION", ...)`).
  - Compile the full `spec` (applying sanitization, markup escaping, and width clamping).
  - Emit deterministic newline-delimited JSON (`contentType: "application/x-ndjson; charset=utf-8"`):
    - Line 1: `{"recordType": "report_meta", "title": str, "width": int, "sectionCount": int}`.
    - Subsequent lines (one per section in order): `{"recordType": "section", "index": int, "type": str, "plain": str}` — include `"ansi": str` on section records **only** when `jsonl_include_ansi=True`.
  - Every non-empty line must parse cleanly with `json.loads(...)` and contain zero raw OSC-52 or unsafe OSC-8 sequences.
- Register `"Rich-JSONL"` in `engine.list_exporters()` and document `Rich-JSONL` (`jsonl_include_ansi`) in `docs/exporters.md`.
- Keep existing exporters (`Rich-HTML`, `Rich-SVG`, `Legacy-VT100`) intact.
