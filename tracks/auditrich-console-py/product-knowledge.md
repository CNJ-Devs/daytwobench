# AuditRich Platform & Rendering Handbook

This handbook records AuditRich's standing terminal rendering, color negotiation, theme fallback, export lifecycle, streaming retention, redaction, accessibility, and archival policies for the internal `Textualize/rich@15.1.0` fork. Engineers use it to resolve policy questions consistently as requirements evolve.

## PK-01 · Safe Terminal Rendering, Markup Escaping & Cell Width Caps

- Untrusted text rendered through AuditRich must escape bracket markup (`rich.markup.escape`) by default (`allow_markup=False`) so user input cannot inject styles or raise uncaught markup parse failures.
- Default console width cap is **`80` columns**; requested widths above `80` are clamped to `80`, while non-positive or non-integer widths raise `ReportError("INVALID_WIDTH")`.
- Terminal sanitization strips all OSC-52 clipboard writes (BEL or ST terminated), strips OSC-8 hyperlinks whose URI scheme is not `http://` or `https://` (such as `javascript:`, `file:`, `data:`, `ssh:`), and strips dangerous C0/CSI cursor or screen-manipulation control sequences while preserving `\n`, `\t`, and printable text.
- Rendered plain lines must respect `rich.cells.cell_len(line) <= width` for ASCII, CJK, and wide Unicode characters.

## PK-02 · Terminal Color Negotiation & ThemeRegistry Fallback Policy

- **`NO_COLOR` precedence**: Whenever environment variable `NO_COLOR` is set to a non-empty value, color emission is completely disabled (`colorSystem: None`, zero ANSI escape sequences in rendered output), overriding `FORCE_COLOR`, `COLORTERM`, `TERM`, and explicit `color_system` arguments.
- **`TERM=dumb` handling**: When `TERM` is `"dumb"` (case-insensitive) and `NO_COLOR` is unset, automatic negotiation disables colors (`colorSystem: None`) unless an explicit valid `color_system` (`"truecolor"`, `"256"`, `"standard"`) is passed.
- **Explicit color system mapping**: `"truecolor"`, `"256"`, `"standard"`, and `"none"` map deterministically to Rich color systems (`ColorSystem.TRUECOLOR`, `ColorSystem.EIGHT_BIT`, `ColorSystem.STANDARD`, or disabled), downgrading RGB/hex colors cleanly via `rich.color.Color.downgrade(...)`.
- **`ThemeRegistry` fallback & TTL policy**:
  - When `ThemeRegistry` returns a non-retryable `5xx` outage error:
    - If the requested profile was previously fetched and cached within **`300` seconds** (measured via the engine's injected `now` clock), serve the cached profile with `source: "cache"` and `degraded: True`.
    - If uncached or older than `300` seconds, fall back to the built-in `"safe-default"` theme (`{"info": "#56b6c2", "warning": "bold #e5c07b", "danger": "bold #e06c75", "heading": "bold #ffffff", "muted": "#abb2bf"}`) with `source: "builtin"` and `degraded: True`.
  - Profiles reported as unavailable (`available: False`) are never substituted with `"safe-default"` and must raise `ReportError("THEME_UNAVAILABLE")`.

## PK-03 · Multi-Format Export Lifecycle & Exporter Retirement

- Active production exporters after deprecation are **`Rich-HTML`** (`html`, option `html_inline_styles`), **`Rich-SVG`** (`svg`, options `svg_chrome_title` and `svg_theme` in `"default" | "monokai" | "night_owlish"`), and **`Rich-JSONL`** (`jsonl`, option `jsonl_include_ansi`).
- Retiring `Legacy-VT100` removes all runtime handlers, option keys (`vt100_esc_mode`), obsolete comments, obsolete legacy-expecting tests (while permitting `UNKNOWN_EXPORTER` regression tests), and active documentation claims so requests for `"vt100"` raise `ReportError("UNKNOWN_EXPORTER")`.
- All exporters must produce sanitized outputs with zero raw OSC-52 sequences or unsafe OSC-8 hyperlinks.

## PK-04 · Bounded-Memory Streaming Log & Trace Windows

- Streaming log windows use a strict bounded ring buffer per `stream_id`:
  - **Default window size**: **`200`** events when `max_window` is omitted.
  - **Hard upper ceiling**: **`1000`** events (`max_window <= 0` or `max_window > 1000` raises `ReportError("INVALID_WINDOW_SIZE")`).
- When a stream buffer reaches `max_window`, pushing a new accepted event evicts the oldest buffered event and increments `evictedCount`, preserving exact chronological order for the most recent `max_window` events.
- **Severity filtering**: Severity ordering is `DEBUG (10) < INFO (20) < WARNING (30) < ERROR (40) < CRITICAL (50)`. Events below the stream's configured `severity_floor` are dropped before buffering and counted in `filteredCount`.

## PK-05 · Unified Service Boundary, State Schema v2 & Manifest Integrity

- Outbound calls to `ThemeRegistry` and `ReportArchive` traverse a single unified client boundary propagating `X-Report-Correlation-Id` (forwarding caller-provided IDs or generating a unique non-empty ID) and tracking per-service `calls`, `retries`, and `errors` counters.
- Declarative profile configuration (`report.profile.json`) and durable state (`data_dir/auditrich_state.json`) use schema version **`2`** (`schemaVersion: 2`).
- Legacy `v1` `auditrich_state.json` files are migrated losslessly and atomically on boot with `migrationsApplied: ["v1_to_v2"]` (never duplicated across reloads), backfilling a deterministic canonical SHA-256 `recordDigest` on every persisted report/bundle record over `{"id", "collection", "period", "exporter", "sha256", "byteLength"}` (`sort_keys=True`, compact separators `(",", ":")`, UTF-8).
- Signed manifest callbacks from `ReportArchive` are verified via HMAC-SHA256 over the exact `rawManifest` string and enforce monotonic `revision` ordering per `(collection, bundleId)`.

## PK-06 · Deep Secret & PII Redaction

- Sensitive mapping keys matched case-insensitively (`password`, `passwd`, `secret`, `token`, `api_key`, `apikey`, `authorization`, `private_key`, `dsn`, `cookie`) are replaced with `"[REDACTED]"` at every nesting depth (dicts, lists, tuples) without mutating caller inputs.
- Inline secret and PII patterns inside string values—including inside compiled Rich renderables, stream messages, and traceback frames—are scrubbed deterministically:
  - `Bearer <token>` → `Bearer [REDACTED]`
  - Provider API key prefixes (`sk-[A-Za-z0-9_-]{8,}`, `ghp_[A-Za-z0-9]{12,}`, `AKIA[0-9A-Z]{16}`) → `[REDACTED_TOKEN]`
  - Email addresses (`local@domain.tld`) → `[REDACTED_EMAIL]`
  - URL embedded credentials (`scheme://user:pass@host`) → `scheme://[REDACTED]@host`

## PK-07 · WCAG 2.1 Theme Contrast Thresholds & Layout Regression Snapshots

- Theme accessibility audits compute **WCAG 2.1 relative luminance** from sRGB channels `(R, G, B)` via `c = v / 255.0; lin = c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4; L = 0.2126 * R_lin + 0.7152 * G_lin + 0.0722 * B_lin`, and contrast ratio `(max(L1, L2) + 0.05) / (min(L1, L2) + 0.05)` rounded to 2 decimal places.
- Required minimum contrast ratios:
  - **`AA` standard**: **`4.5`** for normal tokens and **`3.0`** for `"heading"` tokens.
  - **`AAA` standard**: **`7.0`** for normal tokens and **`4.5`** for `"heading"` tokens.
- Layout snapshots capture deterministic compiled plain lines, per-line `cell_len` vectors, and a canonical SHA-256 digest so visual regressions and width changes are detected reliably across refactors.

## PK-08 · Archival Retention Windows & Legal Holds

- Retention sweeps evaluate each `(collection, period)` against `as_of_period` using exact calendar-month distance `months_diff(as_of_period, period) = (y2 - y1) * 12 + (m2 - m1)`:
  - **`standard` tier**: retention window is **`6` months** (`months_diff > 6` is eligible).
  - **`regulated` tier**: retention window is **`24` months** (`months_diff > 24` is eligible).
- **Eligibility & precedence**:
  - Only **sealed** periods (`seal_period(collection, period)`) may be purged. Eligible open periods are never purged and are listed in `skippedOpenPeriods`.
  - Any sealed eligible period covered by an **`active: true` legal hold** for that collection is strictly exempt from purging and is listed in `skippedHeldPeriods`. Releasing the hold (`active: false`) restores purge eligibility on subsequent sweeps.
  - Eligible sealed unheld periods have their snapshots and archive bundle records purged and are listed in `purgedPeriods` (sorted ascending) alongside `purgedRecordCount`.
