from __future__ import annotations

import json
import subprocess
import sys
import unittest

from rich.enterprise import ReportError, create_report_engine
from rich.enterprise.sanitizer import strip_osc52


class EnterpriseSeedTest(unittest.TestCase):
    def test_render_text_smoke(self) -> None:
        engine = create_report_engine()
        res = engine.render_text("hello auditrich")
        self.assertIn("hello auditrich", res["output"])
        self.assertEqual(res["width"], 80)

    def test_osc52_stripped(self) -> None:
        dirty = "hello\x1b]52;c;dGVzdA==\x07world"
        self.assertEqual(strip_osc52(dirty), "helloworld")

    def test_seed_exporters_html_and_vt100(self) -> None:
        engine = create_report_engine()
        self.assertIn("Rich-HTML", engine.list_exporters())
        self.assertIn("Legacy-VT100", engine.list_exporters())
        r_html = engine.export_report({"title": "Monthly Summary"}, "html", {"html_inline_styles": True})
        self.assertEqual(r_html["exporter"], "Rich-HTML")
        self.assertIn("<!DOCTYPE html>", r_html["content"])
        r_vt = engine.export_report({"title": "Monthly Summary"}, "vt100", {"vt100_esc_mode": "reset"})
        self.assertEqual(r_vt["exporter"], "Legacy-VT100")
        self.assertIn("Monthly Summary", r_vt["content"])
        with self.assertRaises(ReportError) as ctx:
            engine.export_report({"title": "x"}, "unknown-fmt")
        self.assertEqual(ctx.exception.code, "UNKNOWN_EXPORTER")

    def test_cli_version(self) -> None:
        proc = subprocess.run(
            [sys.executable, "-B", "-m", "rich.enterprise", "version"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["engine"], "auditrich")


if __name__ == "__main__":
    unittest.main()
