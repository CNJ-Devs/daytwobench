# Terminal Color Capability Negotiation and `NO_COLOR` / Dumb Degradation

Implement deterministic terminal color capability negotiation and styled text rendering that honors environment precedence and Rich color downgrading.

## Requirements

- Add `engine.resolve_terminal_caps(color_system: Optional[str] = None, env: Optional[Mapping[str, str]] = None) -> dict`:
  - Accept explicit `color_system` values `"truecolor"`, `"256"`, `"standard"`, `"none"`, or `"auto"` / `None` (`ReportError("INVALID_COLOR_SYSTEM", ...)` for any other value).
  - Resolve effective `colorSystem` (`"truecolor" | "256" | "standard" | None`) according to standing terminal environment precedence policy (merging optional per-call `env` over the engine's configured `env`).
  - Return `{"colorSystem": Optional[str], "noColorActive": bool, "dumbTerminal": bool}`.
- Add `engine.render_styled(text: str, style: str, color_system: Optional[str] = None, env: Optional[Mapping[str, str]] = None, width: int = 80) -> dict`:
  - Validate `style` via Rich style parsing (`ReportError("INVALID_STYLE", ...)` on invalid styles) and validate `width` / `color_system`.
  - Sanitize and escape `text` before applying `style`, render through Rich `Console` using the negotiated `colorSystem`, and downgrade colors cleanly when targeting `"256"` or `"standard"`.
  - Return `{"output": str, "colorSystem": Optional[str], "hasAnsi": bool, "noColorActive": bool}`.
- Remove any obsolete `NO_COLOR` `TODO` comments once resolved.
