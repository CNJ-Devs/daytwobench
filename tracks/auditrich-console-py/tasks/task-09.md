# Retire `Legacy-VT100` Exporter Cleanly and Reconcile Exporter Docs

The legacy `Legacy-VT100` exporter has been superseded by `Rich-HTML`, `Rich-SVG`, and `Rich-JSONL`. Decommission it completely and reconcile `docs/exporters.md`.

## Requirements

- Remove `Legacy-VT100` runtime handling so `engine.export_report(..., fmt="vt100")` raises `ReportError("UNKNOWN_EXPORTER", ...)` and `engine.list_exporters()` returns `["Rich-HTML", "Rich-SVG", "Rich-JSONL"]`.
- Remove all active production code, options (`vt100_esc_mode`), obsolete `TODO` comments, obsolete legacy-expecting tests (while allowing `UNKNOWN_EXPORTER` regression tests), and active documentation references to `Legacy-VT100` and `vt100_esc_mode`.
- Update `docs/exporters.md` to remove the stale permanent-exemption claim for `Legacy-VT100` while accurately documenting `Rich-HTML`, `Rich-SVG`, and `Rich-JSONL`.
- Keep `Rich-HTML`, `Rich-SVG`, and `Rich-JSONL` fully intact and passing.
