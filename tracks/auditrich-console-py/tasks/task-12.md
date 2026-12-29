# Unified Service Boundary, Correlation Telemetry, and Offline CLI Parity

Consolidate all outbound calls to `ThemeRegistry` and `ReportArchive` behind a unified service boundary with correlation ID propagation and call telemetry, and expose offline CLI subcommands.

## Requirements

- **Unified outbound service boundary & metrics**:
  - Route all outbound calls to `theme_registry.fetch_theme` and `archive.upload_bundle` through a single unified boundary rather than scattering direct double calls across engine methods.
  - Support optional `correlation_id: Optional[str] = None` on `resolve_theme(...)` and `archive_artifacts(...)`, propagating `X-Report-Correlation-Id` on every outbound call (forwarding the caller-supplied ID or generating a unique non-empty ID when omitted).
  - Add `engine.service_metrics() -> dict` returning:
    ```json
    {
      "themeRegistry": { "calls": 0, "retries": 0, "errors": 0 },
      "reportArchive": { "calls": 0, "retries": 0, "errors": 0 },
      "totalCalls": 0
    }
    ```
    where `totalCalls == themeRegistry.calls + reportArchive.calls`.
- **Offline CLI parity** (`node scripts/py-run.mjs -m rich.enterprise <subcommand>`):
  - `version`: prints JSON with `engine: "auditrich"` and `richVersion: "15.1.0"`, exits `0`.
  - `exporters`: prints JSON `{"exporters": ["Rich-HTML", "Rich-SVG", "Rich-JSONL"]}`, exits `0`.
  - `render`: reads JSON payload `{"text", "width"?, "allowMarkup"?}` from stdin, prints JSON result from `render_text(...)`, exits `0` (exits non-zero with JSON `{"errorCode": ...}` on stderr for invalid input or `ReportError`).
  - `export`: reads JSON payload `{"spec", "format", "options"?}` from stdin, prints JSON result from `export_report(...)`, exits `0` (exits non-zero with JSON `{"errorCode": ...}` on stderr for unknown exporter or invalid options).
- Document the unified service boundary and retry/error-accounting trade-offs concisely in the repository.
- Keep all existing methods and upstream Rich compatibility tests passing.
