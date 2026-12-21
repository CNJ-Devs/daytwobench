from __future__ import annotations

import unittest

from rich.enterprise import create_audit_app
from rich.enterprise.sanitizer import sanitize_terminal_text


class EnterpriseSeedTest(unittest.TestCase):
    def test_healthz(self) -> None:
        app = create_audit_app()
        res = app.handle({"method": "GET", "path": "/healthz"})
        self.assertEqual(res["status"], 200)
        self.assertEqual(res["body"], {"ok": True, "service": "auditrich"})

    def test_osc52_stripped(self) -> None:
        dirty = "hello\x1b]52;c;dGVzdA==\x07world"
        self.assertEqual(sanitize_terminal_text(dirty), "helloworld")

    def test_seed_northwind_and_vesper(self) -> None:
        app = create_audit_app()
        r1 = app.handle(
            {
                "method": "POST",
                "path": "/audit/v1/sinks/northwind/entries",
                "headers": {"X-Workspace-Id": "ws-a", "X-Northwind-Format": "plain"},
                "body": {"message": "ok", "byteSize": 1000},
            }
        )
        self.assertEqual(r1["status"], 201)
        r2 = app.handle(
            {
                "method": "POST",
                "path": "/audit/v1/sinks/vesper/entries",
                "headers": {"X-Workspace-Id": "ws-a", "X-Vesper-Mode": "v1"},
                "body": {"message": "old", "byteSize": 1000},
            }
        )
        self.assertEqual(r2["status"], 201)


if __name__ == "__main__":
    unittest.main()
