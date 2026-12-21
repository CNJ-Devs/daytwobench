from __future__ import annotations

import io
import logging
import os
import unittest
from unittest.mock import patch

from rich.cells import cell_len
from rich.color import Color
from rich.console import Console
from rich.json import JSON
from rich.logging import RichHandler
from rich.markup import escape, render
from rich.measure import Measurement
from rich.panel import Panel
from rich.pretty import pretty_repr
from rich.rule import Rule
from rich.segment import Segment
from rich.table import Table
from rich.text import Text
from rich.theme import Theme
from rich.tree import Tree


class RichUpstreamCompatTest(unittest.TestCase):
    def _console(self, width: int = 80, force_terminal: bool = False) -> tuple[Console, io.StringIO]:
        buf = io.StringIO()
        con = Console(file=buf, width=width, force_terminal=force_terminal, no_color=not force_terminal, _environ={})
        return con, buf

    def test_01_console_print_plain(self) -> None:
        con, buf = self._console()
        con.print("hello rich")
        self.assertIn("hello rich", buf.getvalue())

    def test_02_table_rendering(self) -> None:
        con, buf = self._console(width=60)
        table = Table(title="Metrics")
        table.add_column("Name")
        table.add_column("Value", justify="right")
        table.add_row("Latency", "12ms")
        con.print(table)
        out = buf.getvalue()
        self.assertIn("Metrics", out)
        self.assertIn("12ms", out)

    def test_03_text_wrap_width(self) -> None:
        txt = Text("alpha beta gamma delta epsilon")
        lines = txt.wrap(self._console(width=12)[0], width=12)
        self.assertGreater(len(lines), 1)
        for ln in lines:
            self.assertLessEqual(cell_len(ln.plain), 12)

    def test_04_cell_len_cjk_and_ascii(self) -> None:
        self.assertEqual(cell_len("abc"), 3)
        self.assertEqual(cell_len("中文"), 4)
        self.assertEqual(cell_len("a中b"), 4)

    def test_05_markup_escape_safe(self) -> None:
        raw = "[bold red]danger[/bold red]"
        escaped = escape(raw)
        rendered = render(escaped)
        self.assertEqual(rendered.plain, raw)

    def test_06_color_parse_and_downgrade(self) -> None:
        c = Color.parse("#ff8800")
        self.assertEqual(c.triplet.red, 255)
        self.assertIsNotNone(c.downgrade(1))

    def test_07_theme_override(self) -> None:
        theme = Theme({"info": "bold green"})
        con, buf = self._console(force_terminal=True)
        con.push_theme(theme)
        con.print("[info]ok[/info]")
        self.assertIn("ok", buf.getvalue())

    def test_08_panel_render(self) -> None:
        con, buf = self._console(width=40)
        con.print(Panel("inside", title="Box"))
        out = buf.getvalue()
        self.assertIn("Box", out)
        self.assertIn("inside", out)

    def test_09_tree_render(self) -> None:
        tree = Tree("root")
        tree.add("child-a")
        tree.add("child-b")
        con, buf = self._console(width=40)
        con.print(tree)
        self.assertIn("child-a", buf.getvalue())
        self.assertIn("child-b", buf.getvalue())

    def test_10_rich_handler_logging(self) -> None:
        con, buf = self._console(width=80)
        handler = RichHandler(console=con, show_time=False, show_path=False)
        logger = logging.getLogger("auditrich.compat.test")
        logger.handlers = [handler]
        logger.setLevel(logging.INFO)
        logger.propagate = False
        logger.info("event logged")
        self.assertIn("event logged", buf.getvalue())

    def test_11_json_render(self) -> None:
        con, buf = self._console(width=60)
        con.print(JSON('{"ok": true, "count": 3}'))
        self.assertIn('"count": 3', buf.getvalue())

    def test_12_rule_render(self) -> None:
        con, buf = self._console(width=30)
        con.print(Rule("Section"))
        self.assertIn("Section", buf.getvalue())

    def test_13_pretty_repr(self) -> None:
        out = pretty_repr({"a": [1, 2, 3]}, max_width=40)
        self.assertIn("'a'", out)

    def test_14_segment_split(self) -> None:
        line = [Segment("hello world")]
        lines = list(Segment.split_lines(line))
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0][0].text, "hello world")

    def test_15_measurement_get(self) -> None:
        con, _ = self._console(width=40)
        m = Measurement.get(con, con.options, Text("measurement check"))
        self.assertGreaterEqual(m.maximum, m.minimum)

    def test_16_no_color_env_determinism(self) -> None:
        buf = io.StringIO()
        with patch.dict(os.environ, {"NO_COLOR": "1"}, clear=False):
            con = Console(file=buf, force_terminal=True, width=40)
            con.print("[red]plain[/red]")
        self.assertNotIn("\x1b[", buf.getvalue())
        self.assertIn("plain", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
