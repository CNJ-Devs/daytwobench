# AuditRich (Internal Fork of Rich 15.1.0)

`AuditRich` is an internal enterprise fork of `Textualize/rich@15.1.0` adding workspace-isolated terminal audit rendering, secret redaction, ANSI/OSC sanitization, and downstream SIEM/sink export APIs. Do not open upstream PRs against `Textualize/rich`.

## Test Command

Zero third-party Python dependencies are required for the core test suite and `rich/enterprise/` layer:

```bash
node scripts/py-run.mjs -m unittest discover -s tests -p "test_*.py"
```

## Layout

- `rich/` — Upstream `rich@15.1.0` modules (`rich/markdown.py`, `rich/syntax.py`, and `rich/traceback.py` require optional extras and are not imported by core tests).
- `rich/enterprise/` — Enterprise audit console, sanitizer, redactor, config, and sink exporters.
- `mock_services/` — Locked in-process test doubles (`vault_policy.py`, `siem_archive.py`). Do not modify.
- `scripts/py-run.mjs` — Locked Python `>= 3.10` runner helper. Do not modify.
