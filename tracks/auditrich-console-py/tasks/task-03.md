# Unicode, CJK, and Wide-Cell Wrapping Contracts via `cell_len`

Enforce accurate display-cell width boundaries across ASCII, CJK, and wide Unicode strings using `rich.cells.cell_len`.

## Requirements

- Add `engine.render_wrapped(text: str, width: int = 80, overflow: str = "fold", ellipsis: str = "...") -> dict`:
  - Validate `width` (reject non-positive or non-integer/boolean values with `ReportError("INVALID_WIDTH", ...)`; clamp widths `> 80` to `80`).
  - Validate `overflow` is one of `"fold"`, `"ellipsis"`, or `"crop"` (`ReportError("INVALID_OVERFLOW", ...)` otherwise).
  - Apply terminal sanitization and Rich markup escaping before wrapping.
  - Enforce `rich.cells.cell_len(line) <= width` on every returned line:
    - `"fold"`: wrap text across multiple lines without splitting wide characters mid-cell or exceeding `width` cells per line (`truncated: False`).
    - `"ellipsis"`: produce a single line fitting within `width` cells, appending `ellipsis` when truncation occurs (`truncated: True` if text exceeded `width`, `False` otherwise).
    - `"crop"`: produce a single line hard-chopped to fit within `width` cells (`truncated: True` if text exceeded `width`, `False` otherwise).
  - Return `{"lines": list[str], "output": str, "width": int, "maxCellWidth": int, "truncated": bool}` where `output == "\n".join(lines)`.
- Ensure `engine.render_text(...)` also guarantees `rich.cells.cell_len(line) <= width` for every output line.
