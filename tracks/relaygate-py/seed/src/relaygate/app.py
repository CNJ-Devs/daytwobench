from __future__ import annotations

from typing import Any, Callable, Dict, Mapping, Optional


class RelayGateApp:
    def __init__(
        self,
        data_dir: Optional[str] = None,
        now: Optional[Callable[[], Any]] = None,
        providers: Optional[Mapping[str, Any]] = None,
        env: Optional[Mapping[str, str]] = None,
    ) -> None:
        self.data_dir = data_dir
        self._now = now
        self._providers = dict(providers) if providers else {}
        self._env = dict(env) if env else {}

    def handle(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        method = str(req.get("method", "GET")).upper()
        path = str(req.get("path", "/")).split("?", 1)[0]
        if method == "GET" and path == "/healthz":
            return {
                "status": 200,
                "headers": {"content-type": "application/json"},
                "body": {"ok": True, "service": "relaygate"},
            }
        return {
            "status": 404,
            "headers": {"content-type": "application/json"},
            "body": {"errorCode": "NOT_FOUND"},
        }


def create_app(
    data_dir: Optional[str] = None,
    now: Optional[Callable[[], Any]] = None,
    providers: Optional[Mapping[str, Any]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> RelayGateApp:
    return RelayGateApp(data_dir=data_dir, now=now, providers=providers, env=env)
