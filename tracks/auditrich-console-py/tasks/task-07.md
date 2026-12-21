# `Rich-HTML` Hardening and `Rich-SVG` Multi-Format Export Pipeline

Upgrade `engine.export_report(spec, fmt, options=None)` to compile full structured reports and emit standalone sanitized `Rich-HTML` and `Rich-SVG` artifacts.

## Requirements

- **`Rich-HTML`** (`fmt="html"`, exporter display name `"Rich-HTML"`):
  - Compile full composite `spec` (sections + title) through Rich `Console(record=True)` and export HTML via `export_html(inline_styles=...)` honoring option `html_inline_styles: bool = True` (reject non-boolean with `ReportError("INVALID_EXPORT_OPTION", ...)`).
  - Ensure all section content is sanitized against OSC-52 / unsafe OSC-8 and HTML-safe (no raw `<script>` injection).
  - Return `contentType: "text/html; charset=utf-8"`.
- **`Rich-SVG`** (`fmt="svg"`, exporter display name `"Rich-SVG"`):
  - Export compiled report via Rich `Console(record=True).export_svg(...)` producing valid standalone `<svg ...>...</svg>` output.
  - Support options `svg_chrome_title: str` (defaulting to `spec["title"]`) and `svg_theme: "default" | "monokai" | "night_owlish"` (default `"default"`; reject unknown values with `ReportError("INVALID_EXPORT_OPTION", ...)`).
  - Produce deterministic output (same input spec and options yield identical `content` and `sha256`).
  - Return `contentType: "image/svg+xml; charset=utf-8"`.
- Register `"Rich-SVG"` in `engine.list_exporters()` and document `Rich-SVG` in `docs/exporters.md`.
- Every export returns `{"exporter": str, "format": str, "contentType": str, "content": str, "byteLength": int, "sha256": str}` where `byteLength == len(content.encode("utf-8"))` and `sha256` is the lowercase hex SHA-256 of the UTF-8 content.
- Keep `Legacy-VT100` intact for now and raise `ReportError("UNKNOWN_EXPORTER", ...)` for unknown formats.
