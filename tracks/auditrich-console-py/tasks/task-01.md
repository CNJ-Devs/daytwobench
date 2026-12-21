# Safe Rich Markup Escaping, Width Caps, and Rendering Policy Drift Cleanup

Harden basic text rendering so untrusted bracket markup cannot inject terminal styles or trigger parse errors, enforce the `80`-column width cap, and reconcile stale statements in `docs/rendering-policy.md`.

## Requirements

- **Safe text rendering** (`engine.render_text(text, width=None, allow_markup=False)`):
  - When `allow_markup=False` (default), escape Rich bracket markup via `rich.markup.escape` so bracket tags like `[bold red]alert[/bold red]` or malformed tags like `[/unclosed]` render verbatim without styling or exceptions, and report `markupEscaped: True`.
  - When `allow_markup=True`, render valid Rich markup normally (`markupEscaped: False`) and raise `ReportError("INVALID_MARKUP", ...)` if markup syntax is malformed.
  - Clamp `width` to `80` when omitted or greater than `80`. Reject non-positive integers or non-integer/boolean values with `ReportError("INVALID_WIDTH", ...)`.
  - Return `{"output": str, "width": int, "markupEscaped": bool}`.
- **Rendering policy drift cleanup**:
  - Fix `docs/rendering-policy.md` so it accurately documents the `80`-column default console width cap (not `132`) and states that `NO_COLOR` disables ANSI color emission (not falling back to 256-color).
- Keep all upstream Rich compatibility tests passing.
