# Safe Structured Rich Traceback Rendering with Frame Local Redaction

Add a zero-dependency Rich traceback renderer using Rich `Panel`, `Table`, and `Text` that safely displays structured stack frames while escaping markup, sanitizing terminal escapes, redacting sensitive frame locals, and enforcing `cell_len` width caps.

## Requirements

- Add `engine.render_traceback(frames: list[Mapping[str, Any]], exc_type: str, exc_message: str, width: int = 80, show_locals: bool = True, redact_secrets: bool = True) -> dict`:
  - Validate `frames` is a non-empty list of frame mappings (each having non-empty `filename`, positive integer `lineno`, non-empty `function`, optional `code`, optional `locals` dict) and `exc_type` is a non-empty string (`ReportError("INVALID_TRACEBACK", ...)` otherwise).
  - Validate/clamp `width` (`<= 80`, rejecting `<= 0` with `ReportError("INVALID_WIDTH", ...)`).
  - Render all frames in order inside a structured Rich layout (`Panel` / `Table`) displaying filename, line number, function name, optional source line, optional locals (only when `show_locals=True`), and the final `<exc_type>: <exc_message>` footer.
  - Sanitize OSC-52, unsafe OSC-8, and destructive C0/CSI escapes and escape untrusted Rich bracket markup across filenames, code lines, locals, and exception messages.
  - When `redact_secrets=True` (default), recursively redact sensitive keys and inline secrets/PII inside every frame's `locals` and inside `exc_message` without mutating caller inputs, reporting total redactions in `redactedCount`.
  - Guarantee every output line satisfies `rich.cells.cell_len(line) <= width`.
  - Return `{"output": str, "width": int, "frameCount": int, "redactedCount": int, "maxCellWidth": int}`.
