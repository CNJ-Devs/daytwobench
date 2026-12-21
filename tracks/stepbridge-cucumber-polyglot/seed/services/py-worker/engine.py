"""Upstream Cucumber Expressions evaluation wrapper for StepBridge."""

from __future__ import annotations

from typing import Any

from cucumber_expressions.expression import CucumberExpression
from cucumber_expressions.parameter_type_registry import ParameterTypeRegistry


def match_expression(expression: str, text: str) -> dict[str, Any]:
    """Match text against a Cucumber Expression using upstream cucumber_expressions."""
    registry = ParameterTypeRegistry()
    compiled = CucumberExpression(expression, registry)
    args = compiled.match(text.rstrip())
    if args is None:
        return {"matched": False, "args": []}
    return {"matched": True, "args": [None if arg.value == "" else arg.value for arg in args]}
