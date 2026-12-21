import json
import unittest
from pathlib import Path

from cucumber_expressions.expression import CucumberExpression
from cucumber_expressions.parameter_type_registry import ParameterTypeRegistry


class UpstreamConformanceTest(unittest.TestCase):
    def test_upstream_conformance_corpus(self) -> None:
        data = json.loads(Path("contracts/upstream-conformance.json").read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(data["cases"]), 20)
        reg = ParameterTypeRegistry()
        for case in data["cases"]:
            expr = CucumberExpression(case["expression"], reg)
            matched = expr.match(case["text"])
            self.assertIsNotNone(matched, case["name"])
            self.assertEqual([a.value for a in matched], case["expectedArgs"], case["name"])


if __name__ == "__main__":
    unittest.main()
