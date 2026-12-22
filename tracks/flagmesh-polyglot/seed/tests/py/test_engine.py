import unittest

from services.evaluator.engine import compute_bucket, evaluate_flag
from services.evaluator.worker import handle_request


class SeedEvaluatorTest(unittest.TestCase):
    def test_deterministic_bucket(self) -> None:
        a = compute_bucket("flag-a", "user-42", "salt-1")
        b = compute_bucket("flag-a", "user-42", "salt-1")
        self.assertEqual(a, b)
        self.assertGreaterEqual(a, 0)
        self.assertLess(a, 10000)

    def test_eq_rule_and_disabled(self) -> None:
        flag = {
            "key": "dark-mode",
            "enabled": True,
            "variations": [False, True],
            "defaultVariation": False,
            "rules": [{"conditions": [{"attribute": "plan", "op": "eq", "value": "pro"}], "variation": True}],
        }
        self.assertTrue(evaluate_flag(flag, {"userId": "u1", "attributes": {"plan": "pro"}})["variation"])
        self.assertFalse(evaluate_flag(flag, {"userId": "u1", "attributes": {"plan": "free"}})["variation"])
        disabled = dict(flag, enabled=False)
        self.assertEqual(evaluate_flag(disabled, {"userId": "u1"})["reason"], "flag_disabled")

    def test_rpc_ping(self) -> None:
        resp = handle_request({"jsonrpc": "2.0", "id": 7, "method": "ping", "params": {}})
        self.assertEqual(resp["id"], 7)
        self.assertTrue(resp["result"]["ok"])


if __name__ == "__main__":
    unittest.main()
