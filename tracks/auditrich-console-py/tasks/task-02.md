# Terminal Control Sanitization for OSC-52, OSC-8 Hyperlinks, and C0/CSI Sequences

Harden terminal text sanitization so clipboard escapes, unsafe hyperlink URI schemes, and destructive control sequences cannot pass through AuditRich rendering outputs.

## Requirements

- Add `engine.sanitize_text(text: str) -> dict` returning `{"text": str, "strippedOsc52": int, "strippedUnsafeOsc8": int, "strippedControl": int}`:
  - Strip all OSC-52 clipboard write sequences (both BEL `\x07` and ST `\x1b\\` terminated) and count removals in `strippedOsc52`.
  - Filter OSC-8 hyperlinks: allow `https://` and `http://` targets (and closing empty-target terminators for allowed links), strip all other URI schemes (`javascript:`, `file:`, `data:`, `ssh:`, etc.), and count stripped unsafe hyperlinks in `strippedUnsafeOsc8`.
  - Strip dangerous C0 control bytes (such as NUL `\x00`, BEL `\x07`, BS `\x08`) and destructive CSI screen/cursor manipulation escapes (such as `\x1b[2J`, `\x1b[H`, `\x1b[3J`) while preserving `\n`, `\t`, and printable Unicode text; count removals in `strippedControl`.
- Apply this full sanitization automatically inside `engine.render_text(...)` as well.
- Keep all upstream Rich compatibility tests passing.
