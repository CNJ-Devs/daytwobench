# Bounded-Memory Streaming Log and Trace Windowing Engine

Add an in-memory bounded streaming window engine for high-volume terminal log and trace rendering without unbounded memory growth.

## Requirements

- Add stream lifecycle and rendering methods on the engine:
  - `engine.open_stream(stream_id: str, max_window: Optional[int] = None, severity_floor: str = "INFO") -> dict`:
    - Validate non-empty `stream_id` (`ReportError("INVALID_STREAM", ...)`), valid `severity_floor` (`DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL`; case-insensitive; `ReportError("INVALID_SEVERITY", ...)` otherwise), and `max_window` bounds per standing streaming policy (`ReportError("INVALID_WINDOW_SIZE", ...)` on invalid bounds).
    - Return `{"streamId": str, "maxWindow": int, "severityFloor": str, "bufferedCount": 0, "evictedCount": 0, "filteredCount": 0}`.
  - `engine.push_stream_event(stream_id: str, event: Mapping[str, Any]) -> dict`:
    - Raise `ReportError("STREAM_NOT_FOUND", ...)` if `stream_id` has not been opened.
    - Accept `event` with `{"timestamp"?: str, "level": str, "source"?: str, "message": str}` (validate `level` -> `INVALID_SEVERITY`).
    - Drop events below `severity_floor` (incrementing `filteredCount`, returning `{"accepted": False, "filtered": True, "bufferedCount": int, "evictedCount": int}`).
    - Append accepted events to the bounded window, evicting the oldest event when full (incrementing `evictedCount`) while preserving exact chronological order.
    - Return `{"accepted": True, "filtered": False, "bufferedCount": int, "evictedCount": int}`.
  - `engine.stream_stats(stream_id: str) -> dict`:
    - Return `{"streamId": str, "maxWindow": int, "severityFloor": str, "bufferedCount": int, "evictedCount": int, "filteredCount": int, "events": list[dict]}` (newest `<= maxWindow` events in chronological order).
  - `engine.render_stream_window(stream_id: str, width: int = 80, mode: str = "table") -> dict`:
    - Support `mode` `"table"` (Rich `Table` with columns `Timestamp`, `Level`, `Source`, `Message`) or `"plain"` (`ReportError("INVALID_MODE", ...)` otherwise), validate/clamp `width` (`<= 80`, rejecting `<= 0` with `INVALID_WIDTH`), sanitize OSC/CSI sequences, escape untrusted markup, and guarantee `rich.cells.cell_len(line) <= width` on every line.
    - Return `{"streamId": str, "mode": str, "width": int, "eventCount": int, "output": str, "maxCellWidth": int}`.
