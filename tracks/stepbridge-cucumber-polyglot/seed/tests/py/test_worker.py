import json
import subprocess
import sys
import unittest
from pathlib import Path


class SeedWorkerTest(unittest.TestCase):
    def test_stdio_ping_and_match(self) -> None:
        worker = Path("services/py-worker/worker.py").resolve()
        reqs = [
            {"jsonrpc": "2.0", "id": 1, "method": "ping", "params": {}},
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "match",
                "params": {"expression": "bought {int} {word}", "text": "bought 3 oranges"},
            },
        ]
        proc = subprocess.run(
            [sys.executable, "-B", str(worker)],
            input="\n".join(json.dumps(r) for r in reqs) + "\n",
            text=True,
            capture_output=True,
            check=True,
        )
        lines = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
        self.assertEqual(len(lines), 2)
        self.assertTrue(lines[0]["result"]["ok"])
        self.assertEqual(lines[1]["result"]["matched"], True)
        self.assertEqual(lines[1]["result"]["args"], [3, "oranges"])


if __name__ == "__main__":
    unittest.main()
