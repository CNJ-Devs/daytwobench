# Safe Rich Table and Plain Audit Rendering Endpoint

Add an endpoint that renders workspace audit entries using upstream `rich` (`Console` and `Table`) while enforcing terminal safety and width caps.

## Requirements

- Add `POST /audit/v1/render` (authenticated & workspace-scoped) with body `{ entries?, width?, mode? }`.
  - `mode` is `"plain"` (default) or `"table"`.
  - Clamp `width` to `max_width` (`80` default) when omitted or greater than `80` (reject non-positive integers with `400 INVALID_REQUEST`).
  - Strip unsafe OSC-52 clipboard writes and non-http(s) OSC-8 hyperlink schemes from rendered text.
  - Escape untrusted bracket markup via `rich.markup.escape` so user strings cannot inject terminal styles or crash rendering.
  - Ensure rendered lines respect `rich.cells.cell_len` width boundaries (including CJK text).
  - Return `200` with `{ mode, width, output }`.
