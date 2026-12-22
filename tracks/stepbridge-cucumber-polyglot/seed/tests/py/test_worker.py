import importlib.util
import unittest
from pathlib import Path

_WORKER_PATH = Path("services/py-worker/worker.py").resolve()
_SPEC = importlib.util.spec_from_file_location("stepbridge_worker", _WORKER_PATH)
assert _SPEC and _SPEC.loader
_WORKER = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_WORKER)
handle_request = _WORKER.handle_request


class SeedWorkerTest(unittest.TestCase):
    def test_ping_and_match(self) -> None:
        ping = handle_request({"jsonrpc": "2.0", "id": 1, "method": "ping", "params": {}})
        self.assertTrue(ping["result"]["ok"])
        res = handle_request({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "match",
            "params": {"expression": "bought {int} {word}", "text": "bought 3 oranges"},
        })
        self.assertEqual(res["result"]["matched"], True)
        self.assertEqual(res["result"]["args"], [3, "oranges"])


if __name__ == "__main__":
    unittest.main()
