# Deterministic Rendered Layout Snapshots and Visual Regression Diffing

Add layout snapshot capture and deterministic visual regression diffing so teams can verify Rich report formatting, cell widths, and visual stability across changes.

## Requirements

- **Capture layout snapshot**: Add `engine.capture_layout_snapshot(name: str, spec: Mapping[str, Any], collection: str = "default", period: str = "2026-03", redact: bool = False) -> dict`:
  - Validate non-empty `name` and `collection` (`ReportError("INVALID_REQUEST", ...)`), valid `YYYY-MM` `period` (`ReportError("INVALID_PERIOD", ...)`).
  - Compile `spec` through the Rich report compiler (honoring `redact`, markup escaping, OSC sanitization, and width cap).
  - Compute `lines = plain.splitlines()`, `cellWidths = [rich.cells.cell_len(ln) for ln in lines]`, `byteLength = len(plain.encode("utf-8"))`, and `sha256` as the lowercase hex SHA-256 of the canonical JSON (`sort_keys=True`, compact `(",", ":")`, UTF-8) over `{"name", "collection", "period", "width", "lines", "cellWidths"}`.
  - Store the snapshot (persisting to `auditrich_state.json` when `data_dir` is configured) and return `{"id": str, "name": str, "collection": str, "period": str, "width": int, "lines": list[str], "cellWidths": list[int], "byteLength": int, "sha256": str, "createdAt": str}`.
- **Diff layout snapshots**: Add `engine.diff_layout_snapshots(baseline: Union[str, Mapping[str, Any]], candidate: Union[str, Mapping[str, Any]], width: int = 80) -> dict`:
  - Accept either stored snapshot IDs (raising `ReportError("SNAPSHOT_NOT_FOUND", ...)` if missing) or snapshot dicts directly.
  - Compare `baseline` and `candidate` line-by-line (1-based `lineNo`), reporting:
    - `equal: bool` (True iff `width` and `lines` are identical)
    - `widthChanged: bool`
    - `addedLines: int`, `removedLines: int`
    - `changedLines: list[{"lineNo": int, "before": Optional[str], "after": Optional[str], "cellDelta": int}]` (for every line where `before != after`)
    - `maxCellDelta: int` (maximum `abs(cellDelta)` across changed lines, `0` when equal)
    - `diffOutput: str` (human-readable plain diff output with every line bounded to `rich.cells.cell_len(line) <= width`).
