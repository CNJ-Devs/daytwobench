"""Cucumber Expressions matching wrapper for StepBridge."""

from __future__ import annotations

from typing import Any

from cucumber_expressions.expression import CucumberExpression
from cucumber_expressions.parameter_type_registry import ParameterTypeRegistry


def match_expression(
    expression: str,
    text: str,
    custom_types: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Match a single text string against a Cucumber Expression."""
    # TODO: remove obsolete SOAP parameter adapter placeholder.
    registry = ParameterTypeRegistry()
    compiled = CucumberExpression(expression, registry)
    args = compiled.match(text)
    if args is None:
        return {"matched": False, "args": []}
    return {"matched": True, "args": [arg.value for arg in args]}
