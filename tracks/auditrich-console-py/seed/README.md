# AuditRich (Internal Fork of Rich 15.1.0)

`AuditRich` is an internal Python terminal reporting, rendering, multi-format export, and redaction engine built on `Textualize/rich@15.1.0`. Do not open upstream PRs against `Textualize/rich`.

## Test Command

Zero third-party Python dependencies are required for the core Rich test suite and `rich/enterprise/` layer:

```bash
node scripts/py-run.mjs -m unittest discover -s tests -p "test_*.py"
```

## Layout

- `rich/` — Upstream `rich@15.1.0` modules (`rich/markdown.py`, `rich/syntax.py`, and `rich/traceback.py` require optional extras and are not imported by core tests).
- `rich/enterprise/` — Enterprise reporting engine, terminal sanitizer, redactor, declarative profile config, exporters, and CLI entrypoint (`python -m rich.enterprise`).
- `report.profile.json` — Declarative profile configuration for default width, color behavior, and active exporters.
- `mock_services/` — Locked in-process test doubles (`theme_registry.py`, `report_archive.py`). Do not modify.
- `scripts/py-run.mjs` — Locked Python `>= 3.10` runner helper. Do not modify.
