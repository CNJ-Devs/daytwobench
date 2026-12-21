# WCAG 2.1 Accessibility Contrast Auditing for Rich Themes and Styles

Add a WCAG 2.1 color contrast auditor built on Rich's color parser so theme profiles and custom style maps can be checked against accessibility thresholds before publication.

## Requirements

- Add `engine.audit_theme_contrast(styles: Mapping[str, str], background: str = "#000000", standard: str = "AA") -> dict`:
  - Validate `styles` is a non-empty mapping (`ReportError("INVALID_STYLE", ...)`) and `standard` is `"AA"` or `"AAA"` (`ReportError("INVALID_STANDARD", ...)` otherwise).
  - Parse `background` and every style definition in `styles` using Rich style/color parsing (`rich.style.Style.parse` and `rich.color.Color.get_truecolor()`), supporting hex colors (`#rrggbb`), named ANSI colors, and Rich compound styles such as `"bold #ff8800 on #111111"` (when a style defines its own inline `on <bg>`, evaluate against that inline background; otherwise evaluate against the `background` parameter). Raise `ReportError("INVALID_STYLE", ...)` for unparseable colors or styles.
  - Compute exact WCAG 2.1 relative luminance and contrast ratio (rounded to 2 decimal places) and compare each token against the standing accessibility contrast threshold for `standard`.
  - Return:
    ```json
    {
      "standard": "AA",
      "background": "#000000",
      "passed": true,
      "minRatio": 12.63,
      "entries": [
        { "token": "heading", "foreground": "#ffffff", "background": "#000000", "ratio": 21.0, "requiredRatio": 3.0, "passed": true }
      ],
      "failingTokens": []
    }
    ```
    with `entries` sorted by `token` and `failingTokens` sorted ascending.
