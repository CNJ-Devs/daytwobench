from __future__ import annotations

import io
from datetime import datetime, timezone
from typing import Any, Callable, Mapping, Optional

from rich.console import Console
from .config import load_profile_config
from .exporters import SEED_EXPORTERS, export_html_basic, export_vt100_legacy
from .sanitizer import strip_osc52

# TODO: enforce NO_COLOR precedence over forced color system


class ReportError(ValueError):
    """Structured error raised for contract violations in AuditRich."""

    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


class AuditRichEngine:
    def __init__(
        self,
        data_dir: Optional[str] = None,
        now: Optional[Callable[[], Any]] = None,
        services: Optional[Mapping[str, Any]] = None,
        env: Optional[Mapping[str, str]] = None,
        config_path: Optional[str] = None,
    ) -> None:
        self.data_dir = data_dir
        self._now_fn = now or (lambda: datetime.now(timezone.utc))
        self._services = dict(services) if services else {}
        self._env = dict(env) if env is not None else {}
        self._config_path = config_path
        self._profile = load_profile_config(config_path=config_path, env=self._env)

    def render_text(
        self,
        text: str,
        width: Optional[int] = None,
        allow_markup: bool = False,
    ) -> dict[str, Any]:
        # Baseline seed: does not clamp >80 or escape bracket markup yet
        w = int(width) if width is not None else int(self._profile["defaultWidth"])
        buf = io.StringIO()
        con = Console(file=buf, width=w, force_terminal=False, no_color=True, _environ={})
        con.print(strip_osc52(str(text)), end="")
        return {"output": buf.getvalue(), "width": w, "markupEscaped": False}

    def list_exporters(self) -> list[str]:
        return list(SEED_EXPORTERS)

    def export_report(
        self,
        spec: Mapping[str, Any],
        fmt: str,
        options: Optional[Mapping[str, Any]] = None,
    ) -> dict[str, Any]:
        title = str(spec.get("title", ""))
        opts = dict(options or {})
        if fmt == "html":
            return export_html_basic(
                title,
                width=int(spec.get("width") or 80),
                inline_styles=bool(opts.get("html_inline_styles", True)),
            )
        if fmt == "vt100":
            return export_vt100_legacy(title, options=opts)
        raise ReportError("UNKNOWN_EXPORTER", f"Unknown exporter format: {fmt}")


def create_report_engine(
    data_dir: Optional[str] = None,
    now: Optional[Callable[[], Any]] = None,
    services: Optional[Mapping[str, Any]] = None,
    env: Optional[Mapping[str, str]] = None,
    config_path: Optional[str] = None,
) -> AuditRichEngine:
    return AuditRichEngine(
        data_dir=data_dir,
        now=now,
        services=services,
        env=env,
        config_path=config_path,
    )
