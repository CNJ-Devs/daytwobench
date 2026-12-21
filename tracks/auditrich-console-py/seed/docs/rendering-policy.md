# AuditRich Rendering Policy

## Terminal Output Standards

- Enterprise console rendering strips dangerous OSC-52 clipboard writes and restricts OSC-8 hyperlinks to `https://` and `http://` schemes.
- Default enterprise console width cap is 132 columns.
- CJK and emoji cell widths follow `rich.cells.cell_len` measurements when wrapping or truncating tables.
