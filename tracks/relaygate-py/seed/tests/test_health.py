from __future__ import annotations

import unittest

from relaygate.app import create_app


class HealthTest(unittest.TestCase):
    def test_healthz(self) -> None:
        app = create_app()
        res = app.handle({"method": "GET", "path": "/healthz"})
        self.assertEqual(res["status"], 200)
        self.assertEqual(res["body"], {"ok": True, "service": "relaygate"})

    def test_unknown_route(self) -> None:
        app = create_app()
        res = app.handle({"method": "GET", "path": "/missing"})
        self.assertEqual(res["status"], 404)
        self.assertEqual(res["body"]["errorCode"], "NOT_FOUND")


if __name__ == "__main__":
    unittest.main()
