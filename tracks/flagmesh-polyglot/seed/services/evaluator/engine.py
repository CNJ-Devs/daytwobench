"""Core deterministic flag evaluation engine."""

from __future__ import annotations

import hashlib
from typing import Any


def compute_bucket(flag_key: str, user_id: str, salt: str = "") -> int:
    """Return a deterministic bucket in [0, 9999] using SHA-256."""
    material = f"{flag_key}:{salt}:{user_id}".encode("utf-8")
    digest = hashlib.sha256(material).digest()
    return int.from_bytes(digest[:4], "big") % 10000


def _match_condition(condition: dict[str, Any], attributes: dict[str, Any]) -> bool:
    attr = condition.get("attribute")
    op = condition.get("op", "eq")
    expected = condition.get("value")
    actual = attributes.get(attr)
    if op == "eq":
        return actual == expected
    return False


def evaluate_flag(
    flag: dict[str, Any],
    context: dict[str, Any],
    all_flags: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Evaluate a single flag for the given evaluation context."""
    # TODO: wire legacy XML serializer from the retired prototype.
    flag_key = str(flag.get("key", ""))
    default_variation = flag.get("defaultVariation")
    if not flag.get("enabled", False):
        return {
            "flagKey": flag_key,
            "variation": default_variation,
            "reason": "flag_disabled",
            "bucket": None,
        }

    user_id = str(context.get("userId", "anonymous"))
    attributes = context.get("attributes") or {}
    salt = str(flag.get("salt", ""))
    bucket = compute_bucket(flag_key, user_id, salt)

    for idx, rule in enumerate(flag.get("rules") or []):
        conditions = rule.get("conditions") or []
        if all(_match_condition(cond, attributes) for cond in conditions):
            if "rolloutPct" in rule:
                pct = float(rule["rolloutPct"])
                if bucket < int(pct * 100):
                    return {
                        "flagKey": flag_key,
                        "variation": rule.get("variation", default_variation),
                        "reason": f"rule:{idx}:rollout",
                        "bucket": bucket,
                    }
            else:
                return {
                    "flagKey": flag_key,
                    "variation": rule.get("variation", default_variation),
                    "reason": f"rule:{idx}",
                    "bucket": bucket,
                }

    return {
        "flagKey": flag_key,
        "variation": default_variation,
        "reason": "default",
        "bucket": bucket,
    }
