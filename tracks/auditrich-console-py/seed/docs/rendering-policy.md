# AuditRich Rendering Policy

## Terminal Output Standards

- Default console rendering width is 132 columns.
- Color downgrade falls back to 256-color when NO_COLOR is set.
- Wide Unicode, CJK, and emoji cells must follow `rich.cells.cell_len` width accounting when wrapping or cropping terminal lines.
- Terminal rendering strips unsafe OSC-52 clipboard writes and blocks non-http(s) OSC-8 hyperlink URI schemes.
