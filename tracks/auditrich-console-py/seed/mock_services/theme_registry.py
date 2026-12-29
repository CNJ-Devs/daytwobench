from __future__ import annotations

from typing import Any, Dict, List, Mapping, Optional, Set


def _get_header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v) if v is not None else None
    return None


class ThemeRegistryMock:
    """In-process double for the corporate Rich ThemeRegistry catalog service."""

    def __init__(self) -> None:
        self._profiles: Dict[str, Dict[str, Any]] = {
            "corporate-dark": {
                "available": True,
                "styles": {
                    "info": "#66d9ef",
                    "warning": "bold #ffd866",
                    "danger": "bold #ff6188",
                    "heading": "bold #ffffff",
                    "muted": "#a9b1d6",
                },
            },
            "corporate-light": {
                "available": True,
                "styles": {
                    "info": "#005cc5",
                    "warning": "bold #735c0f",
                    "danger": "bold #b31d28",
                    "heading": "bold #1b1f23",
                    "muted": "#586069",
                },
            },
            "high-contrast": {
                "available": True,
                "styles": {
                    "info": "#00ffff",
                    "warning": "bold #ffff00",
                    "danger": "bold #ff5555",
                    "heading": "bold #ffffff",
                    "muted": "#cccccc",
                },
            },
            "deprecated-amber": {
                "available": False,
                "reason": "deprecated",
                "styles": {},
            },
        }
        self._warm_seen: Set[str] = set()
        self._outage = False
        self._calls: List[Dict[str, Any]] = []

    def register_profile(
        self,
        profile: str,
        styles: Mapping[str, str],
        available: bool = True,
        reason: str = "",
    ) -> None:
        self._profiles[profile] = {
            "available": available,
            "reason": reason,
            "styles": dict(styles),
        }

    def set_outage(self, enabled: bool = True) -> None:
        self._outage = enabled

    def fetch_theme(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        org = _get_header(headers, "X-Theme-Org") or ""
        corr = _get_header(headers, "X-Report-Correlation-Id")
        profile = str(req.get("profile") or "")

        self._calls.append(
            {
                "op": "fetch_theme",
                "org": org,
                "profile": profile,
                "correlationId": corr,
            }
        )

        if not org or org != org.lower():
            return {
                "status": 400,
                "body": {"error": {"code": "ORG_CASE_ERROR", "retryable": False}},
            }

        if self._outage:
            return {
                "status": 503,
                "body": {
                    "error": {
                        "code": "REGISTRY_OFFLINE",
                        "retryable": False,
                        "message": "theme registry temporarily offline",
                    }
                },
            }

        if "-beta-" in profile and profile not in self._warm_seen:
            self._warm_seen.add(profile)
            return {
                "status": 429,
                "body": {
                    "error": {
                        "code": "THEME_CACHE_WARMING",
                        "retryable": True,
                        "message": "theme profile cache warming",
                    }
                },
            }

        rec = self._profiles.get(profile)
        if not rec or not rec.get("available"):
            return {
                "status": 200,
                "body": {
                    "available": False,
                    "reason": rec.get("reason", "not_found") if rec else "not_found",
                    "styles": {},
                },
            }

        return {
            "status": 200,
            "body": {
                "available": True,
                "profile": profile,
                "styles": dict(rec["styles"]),
            },
        }

    def get_calls(self) -> List[Dict[str, Any]]:
        return [dict(c) for c in self._calls]


def create_theme_registry_mock() -> ThemeRegistryMock:
    return ThemeRegistryMock()
