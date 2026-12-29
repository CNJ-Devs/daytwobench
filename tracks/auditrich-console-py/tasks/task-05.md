# ThemeRegistry Catalog Integration, Style Overrides, and Outage Fallback

Integrate AuditRich with the locked `ThemeRegistry` double in `mock_services/theme_registry.py` (injected via `services["theme_registry"]`, defaulting to `create_theme_registry_mock()`). Do not modify `mock_services/theme_registry.py`.

## Requirements

- Add `engine.resolve_theme(profile: str, org: Optional[str] = None, overrides: Optional[Mapping[str, str]] = None) -> dict`:
  - Validate `profile` is a non-empty string (`ReportError("INVALID_PROFILE", ...)` otherwise).
  - Validate any caller-provided `overrides` style strings via Rich style parsing (`ReportError("INVALID_STYLE", ...)` on invalid styles) and merge them on top of the resolved theme without mutating cached registry data.
  - Fetch `profile` from `ThemeRegistry` using the effective organization (`org` or configured `themeOrg`):
    - Ensure transient retryable registry failures succeed cleanly on retry and org header formatting satisfies registry requirements.
    - Reject unavailable or deprecated profiles strictly with `ReportError("THEME_UNAVAILABLE", ...)`.
    - During non-retryable upstream outages, apply standing cached/built-in fallback policy (using the engine's injected `now` clock for cache expiry).
  - Return `{"profile": str, "styles": dict[str, str], "source": "registry" | "cache" | "builtin", "degraded": bool}`.
- Support optional `theme_profile: Optional[str] = None` in `engine.render_styled(...)` so named theme tokens (such as `"danger"` or `"info"`) resolve against the active theme profile.
