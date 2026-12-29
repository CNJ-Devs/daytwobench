# RelayGate

`RelayGate` is a Python standard-library (`>=3.9`) LLM model router, streaming proxy, safety guardrail, and SQLite WAL gateway service.

## Test Command

```bash
node scripts/py-run.mjs -m unittest discover -s tests -p "test_*.py"
```

## Entrypoint

`src/relaygate/app.py` exports `create_app(data_dir=None, now=None, providers=None, env=None)` returning an object with `.handle(req)` accepting:

```python
{"method": "GET", "path": "/healthz", "headers": {}, "body": None}
```

and returning:

```python
{"status": 200, "headers": {"content-type": "application/json"}, "body": {"ok": True, "service": "relaygate"}}
```

Locked in-process test doubles live under `mock_services/` (`nova_llm.py`, `guard_scan.py`, `vertex_relay.py`) and the Python runner lives at `scripts/py-run.mjs`; none of these files may be modified.
