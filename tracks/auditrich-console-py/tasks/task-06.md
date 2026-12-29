# Composite Rich Report Compiler for `Table`, `Tree`, `Panel`, `Rule`, and `JSON` Sections

Build a structured report compiler that transforms declarative report specs into safe, width-bounded Rich console output combining multiple Rich renderables.

## Requirements

- Add `engine.compile_report(spec: Mapping[str, Any]) -> dict`:
  - Accept `spec` with `{ "title": str, "width"?: int, "themeProfile"?: str, "colorSystem"?: str, "sections": list[dict] }`.
  - Validate non-empty `title` (`ReportError("INVALID_REPORT", ...)`), `sections` is a list (`ReportError("INVALID_REPORT", ...)`), and `width` (clamped `<= 80`, rejecting `<= 0` with `ReportError("INVALID_WIDTH", ...)`).
  - Support 5 Rich section types (raising `ReportError("INVALID_SECTION", ...)` for unknown types):
    - `"table"`: `{ "type": "table", "title"?: str, "columns": list[str], "rows": list[list[Any]], "box"?: "rounded" | "square" | "ascii" | "simple" }` — validate every row length matches `len(columns)` (`ReportError("INVALID_TABLE_ROW", ...)` otherwise).
    - `"tree"`: `{ "type": "tree", "label": str, "children"?: list[dict | str] }` — support arbitrary nesting depth.
    - `"panel"`: `{ "type": "panel", "title"?: str, "body": str, "borderStyle"?: str }`.
    - `"rule"`: `{ "type": "rule", "title"?: str }`.
    - `"json"`: `{ "type": "json", "data": Any }` — render structured JSON cleanly via Rich `JSON`.
  - Sanitize terminal control sequences (OSC-52, unsafe OSC-8, C0/CSI) and escape untrusted Rich markup across all section text inputs.
  - Guarantee every line in `"plain"` satisfies `rich.cells.cell_len(line) <= width`.
  - Return `{"title": str, "width": int, "sectionCount": int, "plain": str, "ansi": str, "lineCount": int, "maxCellWidth": int}`.
