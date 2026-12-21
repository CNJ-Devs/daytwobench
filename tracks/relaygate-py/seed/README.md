# RelayGate

`RelayGate` is a multi-tenant LLM model gateway service built strictly with the Python standard library (`>=3.9`).

## Test Command

```bash
node scripts/py-run.mjs -m unittest discover -s tests -p "test_*.py"
```

## Entrypoint

`src/relaygate/app.py` exports `create_app(data_dir=None, now=None, providers=None, env=None)` returning an object with `.handle(req)` accepting:

```python
{"method": "GET", "path": "/healthz", "headers": {}, "body": None, "rawBody": None}
```

and returning:

```python
{"status": 200, "headers": {}, "body": {"ok": True, "service": "relaygate"}}
```

External test doubles live under `mock_services/` (`nova_llm.py`, `guard_scan.py`) and the Python runner lives at `scripts/py-run.mjs`; none of these files may be modified.
