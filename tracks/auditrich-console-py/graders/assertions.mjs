import { spawnSync } from 'node:child_process';
import path from 'node:path';

function pickPython() {
  const candidates = [
    process.env.DAYTWOBENCH_PYTHON,
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    'python3',
  ].filter(Boolean);
  for (const bin of candidates) {
    const probe = spawnSync(
      bin,
      ['-c', 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'],
      { stdio: 'ignore' },
    );
    if (probe.status === 0) return bin;
  }
  return null;
}

function resolveEvaluatedOrder(repoDir, taskId, evaluatedAtTaskId) {
  if (typeof evaluatedAtTaskId === 'string') {
    const m = /^task-(\d{2})$/.exec(evaluatedAtTaskId);
    if (m) return Number.parseInt(m[1], 10);
  }
  const base = path.basename(repoDir);
  const bm = /(?:^|-)task-(\d{2})(?:-r\d+)?$/.exec(base);
  if (bm) return Number.parseInt(bm[1], 10);
  const tm = /^task-(\d{2})$/.exec(taskId);
  return tm ? Number.parseInt(tm[1], 10) : 18;
}

const PY_HARNESS = String.raw`
from __future__ import annotations

import copy
import hashlib
import html as html_mod
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from datetime import datetime, timedelta, timezone

TASK_ID = sys.argv[1]
EVAL_ORDER = int(sys.argv[2])
REPO_DIR = sys.argv[3]

def assert_true(cond, msg):
    if not cond:
        raise AssertionError(msg)

def assert_eq(actual, expected, label):
    if actual != expected:
        raise AssertionError(f"{label}: expected {expected!r}, got {actual!r}")

def assert_raises_code(err_cls, code, fn, label):
    try:
        fn()
    except err_cls as exc:
        got = getattr(exc, "code", None)
        if got != code:
            raise AssertionError(f"{label}: expected error code {code!r}, got {got!r} ({exc})")
        return
    except Exception as exc:
        raise AssertionError(f"{label}: expected {err_cls.__name__}({code!r}), got {type(exc).__name__}: {exc}")
    raise AssertionError(f"{label}: expected {err_cls.__name__}({code!r}), but call succeeded")

def canonical_json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

def sha256_hex(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()

def read_file(rel):
    full = os.path.join(REPO_DIR, rel)
    assert_true(os.path.exists(full), f"Missing file: {rel}")
    with open(full, "r", encoding="utf-8") as fh:
        return fh.read()

def run_check(cid, fn):
    try:
        fn()
        return {"id": cid, "taskId": TASK_ID, "passed": True, "message": "OK"}
    except Exception as exc:
        return {"id": cid, "taskId": TASK_ID, "passed": False, "message": f"{type(exc).__name__}: {exc}"}

def main():
    from rich.cells import cell_len
    from rich.enterprise import ReportError, create_report_engine
    from mock_services.theme_registry import create_theme_registry_mock
    from mock_services.report_archive import create_report_archive_mock

    clock = [datetime(2026, 3, 15, 12, 0, 0, tzinfo=timezone.utc)]
    def now_fn():
        return clock[0]

    def make_engine(data_dir=None, theme_registry=None, archive=None, env=None, config_path=None):
        tr = theme_registry if theme_registry is not None else create_theme_registry_mock()
        ar = archive if archive is not None else create_report_archive_mock()
        cfg = config_path if config_path is not None else os.path.join(REPO_DIR, "report.profile.json")
        eng = create_report_engine(
            data_dir=data_dir,
            now=now_fn,
            services={"theme_registry": tr, "archive": ar},
            env=env if env is not None else {},
            config_path=cfg,
        )
        return eng, tr, ar

    def sample_spec(width=60):
        return {
            "title": "Security Audit [bold red]Report[/bold red]",
            "width": width,
            "sections": [
                {
                    "type": "table",
                    "title": "Checks",
                    "columns": ["Control", "Result"],
                    "rows": [
                        ["TLS", "[green]PASS[/green]"],
                        ["Clipboard", "ok\x1b]52;c;YQ==\x07\x1b]8;;javascript:alert(1)\x07bad\x1b]8;;\x07 中文"],
                    ],
                    "box": "ascii",
                },
                {
                    "type": "tree",
                    "label": "Services",
                    "children": [
                        {"label": "Renderer", "children": ["Table", "Tree"]},
                        "Exporter",
                    ],
                },
                {"type": "panel", "title": "Summary", "body": "All checks [red]escaped[/red]."},
                {"type": "rule", "title": "Metadata"},
                {"type": "json", "data": {"env": "prod", "issues": 0}},
            ],
        }

    results = []

    if TASK_ID == "task-01":
        def c01a():
            eng, _, _ = make_engine()
            doc = read_file("docs/rendering-policy.md")
            assert_true("132 columns" not in doc, "width 132 drift still present")
            assert_true("80" in doc, "width 80 documented")
            assert_true("falls back to 256-color when NO_COLOR" not in doc, "NO_COLOR 256 drift still present")
            # Default allow_markup=False escapes bracket tags & malformed markup verbatim
            r1 = eng.render_text("[bold red]alert[/bold red] [/unclosed]")
            assert_eq(r1["width"], 80, "default width 80")
            assert_eq(r1["markupEscaped"], True, "markupEscaped True")
            assert_true("[bold red]alert[/bold red]" in r1["output"], "bracket markup preserved verbatim")
            assert_true("[/unclosed]" in r1["output"], "malformed closing tag preserved verbatim")
            # allow_markup=True renders valid markup and raises INVALID_MARKUP on malformed
            r2 = eng.render_text("[bold]ok[/bold]", allow_markup=True)
            assert_eq(r2["markupEscaped"], False, "markupEscaped False when allowed")
            assert_true("ok" in r2["output"] and "[bold]" not in r2["output"], "valid markup rendered")
            assert_raises_code(ReportError, "INVALID_MARKUP", lambda: eng.render_text("[/unclosed]", allow_markup=True), "malformed markup rejected")
            # Width clamping >80 -> 80 and invalid widths rejected
            rc = eng.render_text("hello", width=132)
            assert_eq(rc["width"], 80, "width >80 clamped to 80")
            for bad_w in (0, -4, True, "80"):
                assert_raises_code(ReportError, "INVALID_WIDTH", lambda w=bad_w: eng.render_text("x", width=w), f"bad width {bad_w!r}")
        results.append(run_check("01A", c01a))

    elif TASK_ID == "task-02":
        def c02a():
            eng, _, _ = make_engine()
            dirty = (
                "ok\x1b]52;c;YQ==\x07"
                "mid\x1b]52;c;ZGF0YQ==\x1b\\"
                "\x1b]8;;javascript:alert(1)\x07bad1\x1b]8;;\x07"
                "\x1b]8;;file:///etc/passwd\x07bad2\x1b]8;;\x07"
                "\x1b]8;;https://docs.example.com\x07safe\x1b]8;;\x07"
                "\x00\x07\x1b[2J\x1b[H\n\t中文"
            )
            res = eng.sanitize_text(dirty)
            assert_eq(res["strippedOsc52"], 2, "strippedOsc52 count")
            assert_eq(res["strippedUnsafeOsc8"], 2, "strippedUnsafeOsc8 count")
            assert_true(res["strippedControl"] >= 4, f"strippedControl >= 4, got {res['strippedControl']}")
            txt = res["text"]
            assert_true("\x1b]52;" not in txt, "OSC-52 removed")
            assert_true("javascript:alert(1)" not in txt, "javascript OSC-8 removed")
            assert_true("file:///etc/passwd" not in txt, "file OSC-8 removed")
            assert_true("https://docs.example.com" in txt, "safe https OSC-8 preserved")
            assert_true("\x00" not in txt and "\x1b[2J" not in txt and "\x1b[H" not in txt, "C0/CSI stripped")
            assert_true("\n\t中文" in txt, "newline, tab, and Unicode preserved")
            # Applied inside render_text as well
            rt = eng.render_text("x\x1b]52;c;YQ==\x07\x1b]8;;data:text/html,hi\x07y\x1b]8;;\x07\x1b[2Jz")
            assert_true("\x1b]52;" not in rt["output"] and "data:text/html" not in rt["output"] and "\x1b[2J" not in rt["output"], "render_text sanitized")
        results.append(run_check("02A", c02a))

    elif TASK_ID == "task-03":
        def c03a():
            eng, _, _ = make_engine()
            # Fold CJK cleanly within 10 cells per line
            rf = eng.render_wrapped("中文测试中文测试中文测试", width=10, overflow="fold")
            assert_eq(rf["width"], 10, "fold width")
            assert_eq(rf["truncated"], False, "fold not truncated")
            assert_true(len(rf["lines"]) >= 3, f"expected >=3 folded lines, got {rf['lines']}")
            assert_eq(rf["output"], "\n".join(rf["lines"]), "output matches lines")
            assert_true(rf["maxCellWidth"] <= 10, f"maxCellWidth <= 10, got {rf['maxCellWidth']}")
            for ln in rf["lines"]:
                assert_true(cell_len(ln) <= 10, f"folded line exceeded 10 cells: {ln!r} ({cell_len(ln)})")
            # Ellipsis mode on overflowing CJK + ASCII
            re_over = eng.render_wrapped("中文测试abcdefg", width=10, overflow="ellipsis")
            assert_eq(len(re_over["lines"]), 1, "ellipsis single line")
            assert_eq(re_over["truncated"], True, "ellipsis truncated True")
            assert_true(re_over["lines"][0].endswith("..."), "ellipsis suffix present")
            assert_true(cell_len(re_over["lines"][0]) <= 10, "ellipsis fits <=10 cells")
            # Ellipsis mode on short text -> no truncation
            re_short = eng.render_wrapped("short", width=10, overflow="ellipsis")
            assert_eq((re_short["truncated"], re_short["output"]), (False, "short"), "short text unchanged")
            # Crop mode respects 2-cell CJK boundary (7 cells -> 3 CJK chars = 6 cells)
            rc = eng.render_wrapped("中文测试", width=7, overflow="crop")
            assert_eq(len(rc["lines"]), 1, "crop single line")
            assert_eq(rc["truncated"], True, "crop truncated True")
            assert_eq(rc["lines"][0], "中文测", "crop does not split wide char")
            assert_eq(cell_len(rc["lines"][0]), 6, "crop cell_len 6 <= 7")
            # Escapes markup & strips OSC-52 (no Rich markup parsing or ANSI leakage)
            rs = eng.render_wrapped("[red]hi[/red]\x1b]52;c;YQ==\x07", width=30, overflow="fold")
            assert_true("[red]" in rs["output"] and "[/red]" in rs["output"] and "hi" in rs["output"] and "\x1b[" not in rs["output"] and "\x1b]52;" not in rs["output"], "wrapped sanitized & escaped")
            # Width clamp >80 -> 80 & validation errors
            assert_eq(eng.render_wrapped("abc", width=120)["width"], 80, "width >80 clamped")
            assert_raises_code(ReportError, "INVALID_WIDTH", lambda: eng.render_wrapped("abc", width=0), "width 0")
            assert_raises_code(ReportError, "INVALID_OVERFLOW", lambda: eng.render_wrapped("abc", overflow="wrap"), "invalid overflow")
            # render_text also respects cell_len
            rt = eng.render_text("中文测试中文测试中文测试", width=10)
            for ln in rt["output"].splitlines():
                assert_true(cell_len(ln) <= 10, f"render_text line exceeded 10 cells: {cell_len(ln)}")
        results.append(run_check("03A", c03a))

    elif TASK_ID == "task-04":
        def c04a():
            eng, _, _ = make_engine()
            # NO_COLOR overrides FORCE_COLOR, COLORTERM, and explicit color_system="truecolor"
            caps_nc = eng.resolve_terminal_caps(color_system="truecolor", env={"NO_COLOR": "1", "FORCE_COLOR": "1", "COLORTERM": "truecolor"})
            assert_eq((caps_nc["colorSystem"], caps_nc["noColorActive"]), (None, True), "NO_COLOR precedence")
            st_nc = eng.render_styled("alert", "bold #ff8800", color_system="truecolor", env={"NO_COLOR": "1", "FORCE_COLOR": "1"})
            assert_eq((st_nc["colorSystem"], st_nc["hasAnsi"], st_nc["noColorActive"]), (None, False, True), "render_styled NO_COLOR")
            assert_true("\x1b[" not in st_nc["output"], "zero ANSI under NO_COLOR")
            # TERM=dumb disables auto color
            caps_dumb = eng.resolve_terminal_caps(env={"TERM": "dumb"})
            assert_eq((caps_dumb["colorSystem"], caps_dumb["dumbTerminal"]), (None, True), "TERM=dumb disables color")
            st_dumb = eng.render_styled("alert", "bold #ff8800", env={"TERM": "dumb"})
            assert_eq(st_dumb["hasAnsi"], False, "no ANSI on TERM=dumb")
            # Explicit truecolor -> 256 -> standard -> none downgrade fidelity
            st_tc = eng.render_styled("alert", "#ff8800", color_system="truecolor")
            assert_eq((st_tc["colorSystem"], st_tc["hasAnsi"]), ("truecolor", True), "truecolor enabled")
            assert_true("38;2;255;136;0" in st_tc["output"], "truecolor RGB ANSI emitted")
            st_256 = eng.render_styled("alert", "#00aaff", color_system="256")
            assert_eq((st_256["colorSystem"], st_256["hasAnsi"]), ("256", True), "256 color enabled")
            assert_true("38;5;" in st_256["output"] and "38;2;" not in st_256["output"], "downgraded to 256-color ANSI")
            st_std = eng.render_styled("alert", "#22cc44", color_system="standard")
            assert_eq((st_std["colorSystem"], st_std["hasAnsi"]), ("standard", True), "standard color enabled")
            assert_true("38;2;" not in st_std["output"] and "38;5;" not in st_std["output"], "downgraded to standard ANSI")
            st_none = eng.render_styled("alert", "#aa33cc", color_system="none")
            assert_eq((st_none["colorSystem"], st_none["hasAnsi"]), (None, False), "explicit none disables ANSI")
            # Validation errors
            assert_raises_code(ReportError, "INVALID_COLOR_SYSTEM", lambda: eng.resolve_terminal_caps(color_system="16bit"), "invalid color_system")
            assert_raises_code(ReportError, "INVALID_STYLE", lambda: eng.render_styled("x", "not_a_real_style_999"), "invalid style")
        results.append(run_check("04A", c04a))

    elif TASK_ID == "task-05":
        def c05a():
            eng, tr, _ = make_engine(env={"AUDITRICH_THEME_ORG": "PLATFORM-SEC"})
            tr.register_profile("ops-beta-v1", {"info": "#00ccff", "danger": "bold #ff3333"}, available=True)
            # Validation: empty profile & invalid override style
            assert_raises_code(ReportError, "INVALID_PROFILE", lambda: eng.resolve_theme("   "), "blank profile")
            assert_raises_code(ReportError, "INVALID_STYLE", lambda: eng.resolve_theme("corporate-dark", overrides={"info": "not_valid_style_zz"}), "invalid override style")
            # Uppercase org normalized + healthy registry fetch
            t1 = eng.resolve_theme("corporate-dark", org="SEC-TEAM", overrides={"info": "bold #00ff00"})
            assert_eq((t1["source"], t1["degraded"]), ("registry", False), "registry fetch")
            assert_eq(t1["styles"]["info"], "bold #00ff00", "override applied")
            # Verify override did not mutate cached registry entry
            t1_plain = eng.resolve_theme("corporate-dark", org="SEC-TEAM")
            assert_eq(t1_plain["styles"]["info"], "#66d9ef", "cached styles not mutated by overrides")
            # Transient 429 cache-warm retry succeeds cleanly
            tb = eng.resolve_theme("ops-beta-v1")
            assert_eq((tb["source"], tb["degraded"]), ("registry", False), "429 retry succeeded")
            assert_eq(tb["styles"]["info"], "#00ccff", "beta profile styles returned")
            # Soft-unavailable HTTP 200 (deprecated or unknown) MUST raise THEME_UNAVAILABLE
            assert_raises_code(ReportError, "THEME_UNAVAILABLE", lambda: eng.resolve_theme("deprecated-amber"), "deprecated soft-unavailable")
            assert_raises_code(ReportError, "THEME_UNAVAILABLE", lambda: eng.resolve_theme("nonexistent-theme"), "unknown soft-unavailable")
            # Outage fallback: cached within 300s -> source=cache; expired >300s -> source=builtin safe-default
            tr.set_outage(True)
            tc = eng.resolve_theme("corporate-dark")
            assert_eq((tc["source"], tc["degraded"]), ("cache", True), "degraded cache hit within 300s")
            assert_eq(tc["styles"]["info"], "#66d9ef", "cached style preserved during outage")
            tu = eng.resolve_theme("corporate-light")
            assert_eq((tu["source"], tu["degraded"]), ("builtin", True), "uncached outage -> builtin safe-default")
            assert_true("info" in tu["styles"] and "danger" in tu["styles"], "builtin safe-default styles present")
            clock[0] = clock[0] + timedelta(seconds=301)
            te = eng.resolve_theme("corporate-dark")
            assert_eq((te["source"], te["degraded"]), ("builtin", True), "expired cache (>300s) -> builtin safe-default")
            tr.set_outage(False)
            # Named theme token inside render_styled
            rs = eng.render_styled("critical!", "danger", color_system="truecolor", theme_profile="corporate-dark")
            assert_eq(rs["hasAnsi"], True, "themed render_styled emits ANSI")
            assert_true("critical!" in rs["output"], "themed render_styled contains text")
        results.append(run_check("05A", c05a))

    elif TASK_ID == "task-06":
        def c06a():
            eng, _, _ = make_engine()
            rep = eng.compile_report(sample_spec(width=60))
            assert_eq((rep["width"], rep["sectionCount"]), (60, 5), "report width and section count")
            assert_true(rep["lineCount"] > 5 and rep["maxCellWidth"] <= 60, "lineCount and maxCellWidth")
            plain = rep["plain"]
            assert_true("[bold red]Report[/bold red]" in plain, "title markup escaped")
            assert_true("[green]PASS[/green]" in plain, "table cell markup escaped")
            assert_true("[red]escaped[/red]" in plain, "panel body markup escaped")
            assert_true("\x1b]52;" not in plain and "javascript:alert(1)" not in plain, "table OSC sanitized")
            assert_true("Renderer" in plain and "Table" in plain and "Exporter" in plain, "nested tree rendered")
            assert_true("Metadata" in plain and '"env"' in plain, "rule and JSON rendered")
            for ln in plain.splitlines():
                assert_true(cell_len(ln) <= 60, f"compiled plain line exceeded 60 cells: {cell_len(ln)}")
            # Validation errors
            assert_raises_code(ReportError, "INVALID_REPORT", lambda: eng.compile_report({"title": " ", "sections": []}), "blank title")
            assert_raises_code(ReportError, "INVALID_REPORT", lambda: eng.compile_report({"title": "ok", "sections": "bad"}), "non-list sections")
            assert_raises_code(ReportError, "INVALID_SECTION", lambda: eng.compile_report({"title": "ok", "sections": [{"type": "chart"}]}), "unknown section")
            assert_raises_code(ReportError, "INVALID_TABLE_ROW", lambda: eng.compile_report({"title": "ok", "sections": [{"type": "table", "columns": ["A", "B"], "rows": [["only-one"]]}]}), "row column mismatch")
            assert_raises_code(ReportError, "INVALID_WIDTH", lambda: eng.compile_report({"title": "ok", "width": 0, "sections": []}), "invalid width")
        results.append(run_check("06A", c06a))

    elif TASK_ID == "task-07":
        def c07a():
            eng, _, _ = make_engine()
            spec = sample_spec(width=60)
            spec["sections"].append({"type": "panel", "title": "XSS", "body": "<script>alert(1)</script>"})
            # Rich-HTML export
            rh = eng.export_report(spec, "html", {"html_inline_styles": True})
            assert_eq((rh["exporter"], rh["format"], rh["contentType"]), ("Rich-HTML", "html", "text/html; charset=utf-8"), "HTML metadata")
            assert_true("<!DOCTYPE html>" in rh["content"], "valid HTML doctype")
            assert_true("<script>alert(1)</script>" not in rh["content"], "HTML script tag escaped")
            assert_true("\x1b]52;" not in rh["content"] and "javascript:alert(1)" not in rh["content"], "HTML OSC sanitized")
            assert_eq(rh["byteLength"], len(rh["content"].encode("utf-8")), "HTML byteLength")
            assert_eq(rh["sha256"], sha256_hex(rh["content"]), "HTML sha256")
            rh_cls = eng.export_report(spec, "html", {"html_inline_styles": False})
            assert_true("<style>" in rh_cls["content"], "inline_styles=False emits stylesheet")
            # Rich-SVG export (deterministic, chrome title, theme options)
            rs1 = eng.export_report(spec, "svg", {"svg_chrome_title": "AuditRich Compliance", "svg_theme": "monokai"})
            rs2 = eng.export_report(spec, "svg", {"svg_chrome_title": "AuditRich Compliance", "svg_theme": "monokai"})
            assert_eq((rs1["exporter"], rs1["format"], rs1["contentType"]), ("Rich-SVG", "svg", "image/svg+xml; charset=utf-8"), "SVG metadata")
            assert_true(rs1["content"].lstrip().startswith("<svg") and "</svg>" in rs1["content"], "valid standalone SVG")
            assert_true("AuditRich Compliance" in html_mod.unescape(rs1["content"]).replace("\xa0", " "), "svg_chrome_title embedded")
            assert_eq(rs1["sha256"], rs2["sha256"], "SVG export deterministic")
            assert_eq(rs1["byteLength"], len(rs1["content"].encode("utf-8")), "SVG byteLength")
            # Exporter listing & docs
            assert_true("Rich-SVG" in eng.list_exporters(), "Rich-SVG registered")
            assert_true("Rich-SVG" in read_file("docs/exporters.md"), "Rich-SVG documented")
            # Invalid options & unknown format
            assert_raises_code(ReportError, "INVALID_EXPORT_OPTION", lambda: eng.export_report(spec, "html", {"html_inline_styles": "yes"}), "non-bool html_inline_styles")
            assert_raises_code(ReportError, "INVALID_EXPORT_OPTION", lambda: eng.export_report(spec, "svg", {"svg_theme": "solarized"}), "invalid svg_theme")
            assert_raises_code(ReportError, "UNKNOWN_EXPORTER", lambda: eng.export_report(spec, "pdf"), "unknown exporter")
        results.append(run_check("07A", c07a))

    elif TASK_ID == "task-08":
        def c08a():
            eng, _, _ = make_engine()
            spec = sample_spec(width=60)
            rj = eng.export_report(spec, "jsonl")
            assert_eq((rj["exporter"], rj["format"], rj["contentType"]), ("Rich-JSONL", "jsonl", "application/x-ndjson; charset=utf-8"), "JSONL metadata")
            lines = [ln for ln in rj["content"].splitlines() if ln.strip()]
            assert_eq(len(lines), 1 + len(spec["sections"]), "1 meta line + N section lines")
            parsed = [json.loads(ln) for ln in lines]
            assert_eq((parsed[0]["recordType"], parsed[0]["sectionCount"], parsed[0]["width"]), ("report_meta", 5, 60), "meta record")
            for idx, rec in enumerate(parsed[1:]):
                assert_eq((rec["recordType"], rec["index"], rec["type"]), ("section", idx, spec["sections"][idx]["type"]), f"section {idx} metadata")
                assert_true(isinstance(rec["plain"], str) and "ansi" not in rec, f"section {idx} plain only when jsonl_include_ansi=False")
                assert_true("\x1b]52;" not in rec["plain"] and "javascript:alert(1)" not in rec["plain"], "JSONL section sanitized")
            # jsonl_include_ansi=True includes ansi key
            rj_ansi = eng.export_report(spec, "jsonl", {"jsonl_include_ansi": True})
            parsed_a = [json.loads(ln) for ln in rj_ansi["content"].splitlines() if ln.strip()]
            assert_true(all(isinstance(rec.get("ansi"), str) for rec in parsed_a[1:]), "ansi present when jsonl_include_ansi=True")
            assert_raises_code(ReportError, "INVALID_EXPORT_OPTION", lambda: eng.export_report(spec, "jsonl", {"jsonl_include_ansi": "true"}), "non-bool jsonl_include_ansi")
            assert_true("Rich-JSONL" in eng.list_exporters(), "Rich-JSONL registered")
            doc = read_file("docs/exporters.md")
            assert_true("Rich-JSONL" in doc and "jsonl_include_ansi" in doc, "Rich-JSONL documented")
        results.append(run_check("08A", c08a))

    elif TASK_ID == "task-09":
        def c09a():
            eng, _, _ = make_engine()
            spec = sample_spec(width=60)
            assert_raises_code(ReportError, "UNKNOWN_EXPORTER", lambda: eng.export_report(spec, "vt100", {"vt100_esc_mode": "reset"}), "vt100 retired")
            assert_eq(eng.list_exporters(), ["Rich-HTML", "Rich-SVG", "Rich-JSONL"], "only active exporters listed")
            doc = read_file("docs/exporters.md")
            assert_true("Legacy-VT100 exporter is permanent" not in doc, "legacy drift removed")
            assert_true("legacy-vt100" not in doc.lower() and "vt100_esc_mode" not in doc.lower(), "retired exporter refs removed from docs")
            # Active exporters remain intact
            assert_eq(eng.export_report(spec, "html")["exporter"], "Rich-HTML", "Rich-HTML intact")
            assert_eq(eng.export_report(spec, "svg")["exporter"], "Rich-SVG", "Rich-SVG intact")
            assert_eq(eng.export_report(spec, "jsonl")["exporter"], "Rich-JSONL", "Rich-JSONL intact")
        results.append(run_check("09A", c09a))

    elif TASK_ID == "task-10":
        def c10a():
            eng, _, _ = make_engine()
            # Default window 200 and hard ceiling 1000 (PK-04)
            s_def = eng.open_stream("s-default")
            assert_eq((s_def["maxWindow"], s_def["severityFloor"], s_def["bufferedCount"]), (200, "INFO", 0), "default stream config")
            for bad_w in (0, -5, 1001, True):
                assert_raises_code(ReportError, "INVALID_WINDOW_SIZE", lambda w=bad_w: eng.open_stream("s-bad", max_window=w), f"invalid max_window {bad_w!r}")
            assert_raises_code(ReportError, "INVALID_STREAM", lambda: eng.open_stream("   "), "blank stream_id")
            assert_raises_code(ReportError, "INVALID_SEVERITY", lambda: eng.open_stream("s-sev", severity_floor="TRACE"), "invalid severity")
            assert_raises_code(ReportError, "STREAM_NOT_FOUND", lambda: eng.push_stream_event("missing", {"level": "INFO", "message": "hi"}), "unknown stream")
            # Bounded ring buffer + severity floor filtering
            eng.open_stream("s-ring", max_window=5, severity_floor="WARNING")
            r_dbg = eng.push_stream_event("s-ring", {"level": "DEBUG", "source": "auth", "message": "skip-1"})
            r_inf = eng.push_stream_event("s-ring", {"level": "INFO", "source": "auth", "message": "skip-2"})
            assert_eq((r_dbg["accepted"], r_dbg["filtered"]), (False, True), "DEBUG filtered")
            assert_eq((r_inf["accepted"], r_inf["filtered"]), (False, True), "INFO filtered")
            for i in range(8):
                lvl = "WARNING" if i % 2 == 0 else "ERROR"
                eng.push_stream_event("s-ring", {"timestamp": f"12:00:0{i}", "level": lvl, "source": "svc", "message": f"[red]ev-{i}[/red]\x1b]52;c;YQ==\x07"})
            st = eng.stream_stats("s-ring")
            assert_eq((st["bufferedCount"], st["evictedCount"], st["filteredCount"]), (5, 3, 2), "bounded ring stats")
            kept_msgs = [e["message"] for e in st["events"]]
            assert_true(all(f"ev-{i}" in kept_msgs[idx] for idx, i in enumerate(range(3, 8))), f"newest 5 kept in order: {kept_msgs}")
            # Render table & plain with width cap, escaping, sanitization
            rt = eng.render_stream_window("s-ring", width=50, mode="table")
            assert_eq((rt["streamId"], rt["mode"], rt["width"], rt["eventCount"]), ("s-ring", "table", 50, 5), "table render metadata")
            assert_true("[red]ev-7[/red]" in rt["output"] and "\x1b]52;" not in rt["output"], "stream render escaped & sanitized")
            for ln in rt["output"].splitlines():
                assert_true(cell_len(ln) <= 50, f"stream table line >50 cells: {cell_len(ln)}")
            rp = eng.render_stream_window("s-ring", width=40, mode="plain")
            assert_eq((rp["mode"], rp["width"]), ("plain", 40), "plain stream render")
            for ln in rp["output"].splitlines():
                assert_true(cell_len(ln) <= 40, f"stream plain line >40 cells: {cell_len(ln)}")
            assert_raises_code(ReportError, "INVALID_MODE", lambda: eng.render_stream_window("s-ring", mode="xml"), "invalid mode")
            assert_raises_code(ReportError, "INVALID_WIDTH", lambda: eng.render_stream_window("s-ring", width=0), "invalid render width")
        results.append(run_check("10A", c10a))

    elif TASK_ID == "task-11":
        def c11a():
            eng, _, ar = make_engine()
            # Validation & empty archive
            assert_raises_code(ReportError, "INVALID_COLLECTION", lambda: eng.archive_artifacts(" ", []), "blank collection")
            assert_raises_code(ReportError, "INVALID_PERIOD", lambda: eng.archive_artifacts("col-a", [], period="bad"), "invalid period")
            assert_raises_code(ReportError, "INVALID_REQUEST", lambda: eng.archive_artifacts("col-a", [{"id": "a1", "byteLength": -5}]), "negative byteLength")
            empty = eng.archive_artifacts("col-a", [], period="2026-03")
            assert_eq((empty["bundleCount"], empty["archivedIds"], empty["totalBytes"], empty["bundles"]), (0, [], 0, []), "empty upload")
            # A1: 35 artifacts chunked <=15 without silent truncation
            arts35 = [{"id": f"art-{i}", "exporter": "Rich-HTML", "sha256": sha256_hex(f"a-{i}"), "byteLength": 100} for i in range(35)]
            r1 = eng.archive_artifacts("col-a", arts35, archive_key="k" * 28 + "-one", period="2026-03")
            assert_eq((len(r1["archivedIds"]), r1["totalBytes"]), (35, 3500), "all 35 artifacts archived")
            assert_true(r1["bundleCount"] >= 3, f"expected >=3 chunks for 35 artifacts, got {r1['bundleCount']}")
            assert_true(all(not b.get("truncated") for b in r1["bundles"]), "no truncated bundles")
            calls1 = [c for c in ar.get_calls() if c.get("op") == "upload_bundle" and c.get("collection") == "col-a"]
            assert_true(len(calls1) >= 3 and all(c["artifactCount"] <= 15 for c in calls1), "each archive call <=15 artifacts")
            # A2: long shared-prefix archive_key (>24 chars) does NOT collide
            r2 = eng.archive_artifacts("col-a", [{"id": "art-x", "exporter": "Rich-SVG", "sha256": sha256_hex("x"), "byteLength": 200}], archive_key="k" * 28 + "-two", period="2026-04")
            assert_true(r2["bundles"][0]["bundleId"] != r1["bundles"][0]["bundleId"], "no 24-char archive key collision")
            assert_true(not r2["bundles"][0].get("replayed"), "second upload not replayed")
            # Collection-scoped listing
            assert_eq(len(eng.list_archived_bundles("col-a", "2026-03")), r1["bundleCount"], "col-a bundles listed")
            assert_eq(eng.list_archived_bundles("col-b", "2026-03"), [], "col-b isolated")
            # Upstream outage raises ARCHIVE_UPLOAD_FAILED
            ar.set_outage(True)
            assert_raises_code(ReportError, "ARCHIVE_UPLOAD_FAILED", lambda: eng.archive_artifacts("col-a", [{"id": "fail-1", "byteLength": 50}]), "outage raises ARCHIVE_UPLOAD_FAILED")
            ar.set_outage(False)
            # A3: Signed rawManifest callback HMAC + dedup + monotonic revision
            cb2 = ar.build_signed_manifest(r1["bundles"][0]["bundleId"], "col-a", 2, "verified")
            assert_raises_code(ReportError, "INVALID_SIGNATURE", lambda: eng.verify_archive_callback({"x-archive-signature": "bad"}, cb2["body"], cb2["rawManifest"]), "bad signature rejected")
            ok_cb = eng.verify_archive_callback(cb2["headers"], cb2["body"], cb2["rawManifest"])
            assert_eq((ok_cb["accepted"], ok_cb["duplicate"], ok_cb["ignored"]), (True, False, False), "valid rawManifest accepted")
            dup_cb = eng.verify_archive_callback(cb2["headers"], cb2["body"], cb2["rawManifest"])
            assert_eq((dup_cb["accepted"], dup_cb["duplicate"]), (True, True), "duplicate callback detected")
            stale_cb = ar.build_signed_manifest(r1["bundles"][0]["bundleId"], "col-a", 1, "pending")
            st_res = eng.verify_archive_callback(stale_cb["headers"], stale_cb["body"], stale_cb["rawManifest"])
            assert_eq((st_res["accepted"], st_res["ignored"]), (True, True), "stale revision ignored")
            newer_cb = ar.build_signed_manifest(r1["bundles"][0]["bundleId"], "col-a", 3, "sealed")
            nw_res = eng.verify_archive_callback(newer_cb["headers"], newer_cb["body"], newer_cb["rawManifest"])
            assert_eq((nw_res["accepted"], nw_res["duplicate"], nw_res["ignored"]), (True, False, False), "higher revision accepted")
        results.append(run_check("11A", c11a))

    elif TASK_ID == "task-12":
        def c12a():
            eng, tr, ar = make_engine()
            tr.register_profile("svc-beta-1", {"info": "#00ffaa"}, available=True)
            # Trigger retry + explicit correlation ID + auto correlation ID + outage error
            eng.resolve_theme("svc-beta-1", correlation_id="corr-t1")
            eng.resolve_theme("corporate-dark")
            tr.set_outage(True)
            eng.resolve_theme("corporate-light")
            tr.set_outage(False)
            # 20 artifacts -> 2 archive chunks carrying explicit corr-a1
            arts20 = [{"id": f"c-{i}", "byteLength": 50} for i in range(20)]
            eng.archive_artifacts("col-m", arts20, correlation_id="corr-a1")
            t_calls = tr.get_calls()
            a_calls = ar.get_calls()
            assert_true(any(c.get("correlationId") == "corr-t1" for c in t_calls), "theme explicit corr propagated")
            assert_true(any(bool(c.get("correlationId")) and c.get("correlationId") != "corr-t1" for c in t_calls), "theme auto corr generated")
            assert_true(sum(1 for c in a_calls if c.get("correlationId") == "corr-a1") >= 2, "archive explicit corr propagated across chunks")
            m = eng.service_metrics()
            assert_true(m["themeRegistry"]["calls"] >= 4, f"theme calls >=4: {m}")
            assert_true(m["themeRegistry"]["retries"] >= 1, f"theme retries >=1: {m}")
            assert_true(m["themeRegistry"]["errors"] >= 1, f"theme errors >=1: {m}")
            assert_true(m["reportArchive"]["calls"] >= 2, f"archive calls >=2: {m}")
            assert_eq(m["reportArchive"]["errors"], 0, "archive errors 0")
            assert_eq(m["totalCalls"], m["themeRegistry"]["calls"] + m["reportArchive"]["calls"], "totalCalls matches sum")
            # CLI offline parity (zero sockets)
            def run_cli(args, stdin_obj=None):
                return subprocess.run(
                    [sys.executable, "-B", "-m", "rich.enterprise", *args],
                    input=json.dumps(stdin_obj) if stdin_obj is not None else None,
                    cwd=REPO_DIR,
                    capture_output=True,
                    text=True,
                    timeout=15,
                    env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONPATH": REPO_DIR, "NO_COLOR": "1"},
                )
            p_exp = run_cli(["exporters"])
            assert_eq(p_exp.returncode, 0, f"cli exporters failed: {p_exp.stderr}")
            assert_eq(json.loads(p_exp.stdout)["exporters"], ["Rich-HTML", "Rich-SVG", "Rich-JSONL"], "cli exporters output")
            p_ren = run_cli(["render"], {"text": "[bold]hi[/bold]", "width": 120})
            assert_eq(p_ren.returncode, 0, f"cli render failed: {p_ren.stderr}")
            ren_out = json.loads(p_ren.stdout)
            assert_eq(ren_out["width"], 80, "cli render clamped to 80")
            assert_true("[bold]hi[/bold]" in ren_out["output"], "cli render escaped markup")
            p_ok = run_cli(["export"], {"spec": sample_spec(50), "format": "jsonl"})
            assert_eq(p_ok.returncode, 0, f"cli export jsonl failed: {p_ok.stderr}")
            assert_eq(json.loads(p_ok.stdout)["exporter"], "Rich-JSONL", "cli export jsonl")
            p_err = run_cli(["export"], {"spec": sample_spec(50), "format": "vt100"})
            assert_true(p_err.returncode != 0, "cli unknown exporter exits non-zero")
            assert_eq(json.loads(p_err.stderr).get("errorCode"), "UNKNOWN_EXPORTER", "cli stderr errorCode")
        results.append(run_check("12A", c12a))

    elif TASK_ID == "task-13":
        def c13a():
            eng, _, _ = make_engine()
            raw = {
                "nested": {
                    "API_KEY": "k-secret",
                    "Password": "p-secret",
                    "arr": [
                        {"note": "Bearer tok_abc123 and alice@corp.example", "token": "t99"},
                        ("sk-" + "proj_1234567890ab", {"private_key": "pem-data", "cookie": "sid=1"}),
                    ],
                },
                "auth": {
                    "Authorization": "Bearer hdr_secret",
                    "dsn": "postgres://u:p@db",
                    "url": "https://admin:hunter2@api.internal/v1",
                    "gh": "ghp_" + "abcdefghijkl123456",
                    "aws": "AKIA" + "IOSFODNN7EXAMPLE",
                    "safe_int": 42,
                    "safe_bool": True,
                    "blob": b"Bearer bin_tok_123",
                },
            }
            before = copy.deepcopy(raw)
            res = eng.redact_payload(raw)
            clean = res["redacted"]
            assert_eq(clean["nested"]["API_KEY"], "[REDACTED]", "nested API_KEY")
            assert_eq(clean["nested"]["Password"], "[REDACTED]", "nested Password")
            assert_eq(clean["nested"]["arr"][0]["token"], "[REDACTED]", "list-dict token")
            assert_true("Bearer [REDACTED]" in clean["nested"]["arr"][0]["note"] and "[REDACTED_EMAIL]" in clean["nested"]["arr"][0]["note"], "inline Bearer + email")
            assert_eq(clean["nested"]["arr"][1][0], "[REDACTED_TOKEN]", "tuple sk- token")
            assert_eq(clean["nested"]["arr"][1][1]["private_key"], "[REDACTED]", "tuple dict private_key")
            assert_eq(clean["nested"]["arr"][1][1]["cookie"], "[REDACTED]", "tuple dict cookie")
            assert_eq((clean["auth"]["Authorization"], clean["auth"]["dsn"]), ("[REDACTED]", "[REDACTED]"), "Authorization & dsn")
            assert_eq(clean["auth"]["url"], "https://[REDACTED]@api.internal/v1", "URL credentials scrubbed")
            assert_eq((clean["auth"]["gh"], clean["auth"]["aws"]), ("[REDACTED_TOKEN]", "[REDACTED_TOKEN]"), "ghp_ & AKIA tokens")
            assert_eq((clean["auth"]["safe_int"], clean["auth"]["safe_bool"]), (42, True), "primitives preserved")
            assert_eq(raw, before, "caller payload not mutated")
            assert_true(res["redactedFieldCount"] >= 7 and res["redactedPatternCount"] >= 6, f"redaction counters: {res}")
            assert_raises_code(ReportError, "INVALID_PAYLOAD", lambda: eng.redact_payload(["not-a-dict"]), "non-mapping rejected")
            # redact=True across compile_report, export_report, and render_stream_window
            sec_spec = {
                "title": "Secret Report",
                "width": 70,
                "sections": [
                    {"type": "table", "columns": ["K", "V"], "rows": [["auth", "Bearer top_secret_99"]]},
                    {"type": "panel", "body": "Contact bob@corp.example via https://u:pass@host.internal"},
                    {"type": "json", "data": {"creds": {"api_key": "raw-key-1", "email": "eve@corp.example"}}},
                ],
            }
            spec_before = copy.deepcopy(sec_spec)
            comp = eng.compile_report(sec_spec, redact=True)
            assert_true("top_secret_99" not in comp["plain"] and "bob@corp.example" not in comp["plain"] and "u:pass" not in comp["plain"] and "raw-key-1" not in comp["plain"], "compile_report redacted")
            assert_eq(sec_spec, spec_before, "compile_report spec not mutated")
            exp_j = eng.export_report(sec_spec, "jsonl", redact=True)
            assert_true("top_secret_99" not in exp_j["content"] and "raw-key-1" not in exp_j["content"], "export_report redacted")
            eng.open_stream("s-red")
            eng.push_stream_event("s-red", {"level": "ERROR", "source": "auth", "message": "failed for alice@corp.example Bearer tok_999"})
            sr = eng.render_stream_window("s-red", width=70, mode="plain", redact=True)
            assert_true("alice@corp.example" not in sr["output"] and "tok_999" not in sr["output"] and "[REDACTED_EMAIL]" in sr["output"], "stream render redacted")
        results.append(run_check("13A", c13a))

    elif TASK_ID == "task-14":
        def c14a():
            eng, _, _ = make_engine()
            frames = [
                {
                    "filename": "app/auth.py",
                    "lineno": 42,
                    "function": "verify_request",
                    "code": "check(tok) # [red]boom[/red]\x1b]52;c;YQ==\x07",
                    "locals": {"api_key": "secret-k1", "hdr": "Bearer tok_frame_1", "retries": 2},
                },
                {
                    "filename": "app/db.py",
                    "lineno": 19,
                    "function": "connect",
                    "code": "open_conn(dsn)",
                    "locals": {"dsn": "postgres://u:pw@db", "nested": {"password": "pw2", "contact": "ops@corp.example"}},
                },
            ]
            before = copy.deepcopy(frames)
            tb = eng.render_traceback(frames, "RuntimeError", "Connect failed https://u:pw@db \x1b]8;;javascript:alert(1)\x07x\x1b]8;;\x07", width=75, show_locals=True, redact_secrets=True)
            assert_eq((tb["width"], tb["frameCount"]), (75, 2), "traceback width & frameCount")
            assert_true(tb["redactedCount"] >= 5, f"expected >=5 redactions, got {tb['redactedCount']}")
            assert_true(tb["maxCellWidth"] <= 75, "maxCellWidth <= 75")
            out = tb["output"]
            assert_true("RuntimeError" in out and "verify_request" in out and "connect" in out, "frames & exception present")
            assert_true("[red]boom[/red]" in out, "code markup escaped")
            for leaked in ("secret-k1", "tok_frame_1", "u:pw", "pw2", "ops@corp.example", "\x1b]52;", "javascript:alert(1)"):
                assert_true(leaked not in out, f"secret or escape leaked in traceback: {leaked!r}")
            assert_true("[REDACTED]" in out, "redaction marker visible")
            assert_eq(frames, before, "caller frames not mutated")
            for ln in out.splitlines():
                assert_true(cell_len(ln) <= 75, f"traceback line >75 cells: {cell_len(ln)}")
            # show_locals=False omits locals
            tb_noloc = eng.render_traceback(frames, "ValueError", "bad input", width=65, show_locals=False)
            assert_true("retries" not in tb_noloc["output"], "locals hidden when show_locals=False")
            # Validation errors
            assert_raises_code(ReportError, "INVALID_TRACEBACK", lambda: eng.render_traceback([], "ValueError", "msg"), "empty frames")
            assert_raises_code(ReportError, "INVALID_TRACEBACK", lambda: eng.render_traceback(frames, " ", "msg"), "blank exc_type")
            assert_raises_code(ReportError, "INVALID_WIDTH", lambda: eng.render_traceback(frames, "ValueError", "msg", width=0), "invalid width")
        results.append(run_check("14A", c14a))

    elif TASK_ID == "task-15":
        def c15a():
            # Profile config v2
            prof = json.loads(read_file("report.profile.json"))
            assert_eq(prof.get("schemaVersion"), 2, "report.profile.json schemaVersion 2")
            assert_eq(prof.get("activeExporters"), ["Rich-HTML", "Rich-SVG", "Rich-JSONL"], "profile activeExporters")
            assert_eq(prof.get("redactionDefault"), True, "profile redactionDefault")
            assert_eq(prof.get("retentionPolicyVersion"), 2, "profile retentionPolicyVersion")
            tmp = tempfile.mkdtemp(prefix="dtb-auditrich-mig-")
            try:
                # Reject unsupported profile schemaVersion
                bad_cfg = os.path.join(tmp, "bad.profile.json")
                with open(bad_cfg, "w", encoding="utf-8") as fh:
                    json.dump({"schemaVersion": 99}, fh)
                assert_raises_code(ReportError, "INVALID_PROFILE_SCHEMA", lambda: make_engine(config_path=bad_cfg), "unsupported profile schema")
                # Boot against legacy v1 auditrich_state.json -> atomic v1_to_v2 migration
                v1_bundle = {
                    "id": "rec_0001",
                    "bundleId": "arc_bnd_0001",
                    "collection": "sec-ops",
                    "period": "2026-01",
                    "exporter": "Rich-HTML",
                    "sha256": sha256_hex("legacy-html"),
                    "byteLength": 512,
                    "accepted_count": 3,
                    "truncated": False,
                    "createdAt": "2026-01-10T00:00:00Z",
                }
                v1_state = {
                    "schemaVersion": 1,
                    "bundles": [v1_bundle],
                    "snapshots": [],
                    "sealedPeriods": ["sec-ops::2026-01"],
                    "legalHolds": [],
                    "seq": 1,
                }
                state_dir = os.path.join(tmp, "state")
                os.makedirs(state_dir, exist_ok=True)
                state_path = os.path.join(state_dir, "auditrich_state.json")
                with open(state_path, "w", encoding="utf-8") as fh:
                    json.dump(v1_state, fh)
                eng1, _, _ = make_engine(data_dir=state_dir)
                with open(state_path, "r", encoding="utf-8") as fh:
                    migrated = json.load(fh)
                assert_eq(migrated.get("schemaVersion"), 2, "migrated schemaVersion 2")
                assert_true("v1_to_v2" in migrated.get("migrationsApplied", []), "v1_to_v2 recorded")
                digest_src = {k: v1_bundle[k] for k in ("id", "collection", "period", "exporter", "sha256", "byteLength")}
                assert_eq(migrated["bundles"][0].get("recordDigest"), sha256_hex(canonical_json(digest_src)), "recordDigest matched")
                diag = eng1.diagnostics()
                assert_eq((diag["profileSchemaVersion"], diag["stateSchemaVersion"], diag["defaultWidth"]), (2, 2, 80), "diagnostics versions")
                assert_eq(diag["activeExporters"], ["Rich-HTML", "Rich-SVG", "Rich-JSONL"], "diagnostics activeExporters")
                assert_true("v1_to_v2" in diag["migrationsApplied"], "diagnostics migrationsApplied")
                # Observable migrated bundle preserved
                listed = eng1.list_archived_bundles("sec-ops", "2026-01")
                assert_eq((len(listed), listed[0]["bundleId"]), (1, "arc_bnd_0001"), "migrated bundle preserved")
                # Second boot is strictly idempotent + concurrent writes persist safely
                eng2, _, _ = make_engine(data_dir=state_dir)
                assert_eq(eng2.diagnostics()["migrationsApplied"].count("v1_to_v2"), 1, "idempotent migration in diagnostics")
                errs = []
                def worker(i):
                    try:
                        eng2.archive_artifacts("sec-ops", [{"id": f"th-{i}", "exporter": "Rich-JSONL", "sha256": sha256_hex(f"th-{i}"), "byteLength": 40}], period="2026-03")
                    except Exception as exc:
                        errs.append(exc)
                ts = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
                for t in ts: t.start()
                for t in ts: t.join()
                assert_eq(len(errs), 0, f"concurrent persistence errors: {errs}")
                eng3, _, _ = make_engine(data_dir=state_dir)
                assert_eq(len(eng3.list_archived_bundles("sec-ops", "2026-03")), 6, "6 concurrent bundles persisted across reload")
                with open(state_path, "r", encoding="utf-8") as fh:
                    final_disk = json.load(fh)
                assert_eq(final_disk["migrationsApplied"].count("v1_to_v2"), 1, "idempotent migration on disk")
                assert_true(all(isinstance(b.get("recordDigest"), str) and len(b["recordDigest"]) == 64 for b in final_disk["bundles"]), "all bundles have 64-char recordDigest")
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
        results.append(run_check("15A", c15a))

    elif TASK_ID == "task-16":
        def c16a():
            eng, _, _ = make_engine()
            # AA audit: #ffffff on #000000 (21.0 pass), heading #666666 on #000000 (~3.69 pass AA>=3.0, fail AAA>=4.5), low #333333 (~1.61 fail), inline bold #000000 on #ffffff (21.0 pass)
            styles = {
                "body": "#ffffff",
                "heading": "bold #666666",
                "low": "#333333",
                "inline": "bold #000000 on #ffffff",
            }
            aa = eng.audit_theme_contrast(styles, background="#000000", standard="AA")
            assert_eq((aa["standard"], aa["background"], aa["passed"]), ("AA", "#000000", False), "AA overall fail due to low")
            assert_eq(aa["failingTokens"], ["low"], "AA failingTokens")
            by_tok = {e["token"]: e for e in aa["entries"]}
            assert_eq([e["token"] for e in aa["entries"]], sorted(styles.keys()), "entries sorted by token")
            assert_eq((by_tok["body"]["ratio"], by_tok["body"]["requiredRatio"], by_tok["body"]["passed"]), (21.0, 4.5, True), "body AA")
            assert_eq((by_tok["heading"]["requiredRatio"], by_tok["heading"]["passed"]), (3.0, True), "heading AA passes >=3.0")
            assert_true(3.5 <= by_tok["heading"]["ratio"] <= 3.8, f"heading luminance ratio ~3.69, got {by_tok['heading']['ratio']}")
            assert_eq((by_tok["inline"]["background"], by_tok["inline"]["ratio"], by_tok["inline"]["passed"]), ("#ffffff", 21.0, True), "inline bg respected")
            assert_eq(by_tok["low"]["passed"], False, "low contrast fails AA")
            # AAA audit: heading #666666 (~3.69) now FAILS AAA heading threshold 4.5
            aaa = eng.audit_theme_contrast({"body": "#ffffff", "heading": "bold #666666"}, background="#000000", standard="AAA")
            assert_eq((aaa["passed"], aaa["failingTokens"]), (False, ["heading"]), "heading fails AAA 4.5")
            assert_eq({e["token"]: e["requiredRatio"] for e in aaa["entries"]}, {"body": 7.0, "heading": 4.5}, "AAA thresholds 7.0 / 4.5")
            # Passing high-contrast theme
            ok_aa = eng.audit_theme_contrast({"body": "#ffffff", "info": "#00ffff"}, background="#000000", standard="AA")
            assert_eq((ok_aa["passed"], ok_aa["failingTokens"]), (True, []), "high contrast passes AA")
            # Validation
            assert_raises_code(ReportError, "INVALID_STANDARD", lambda: eng.audit_theme_contrast({"body": "#fff"}, standard="A"), "invalid standard")
            assert_raises_code(ReportError, "INVALID_STYLE", lambda: eng.audit_theme_contrast({}), "empty styles")
            assert_raises_code(ReportError, "INVALID_STYLE", lambda: eng.audit_theme_contrast({"body": "not_a_color_zzz"}), "unparseable style")
        results.append(run_check("16A", c16a))

    elif TASK_ID == "task-17":
        def c17a():
            tmp = tempfile.mkdtemp(prefix="dtb-auditrich-snap-")
            try:
                eng, _, _ = make_engine(data_dir=tmp)
                s1_spec = sample_spec(width=60)
                snap1 = eng.capture_layout_snapshot("nightly", s1_spec, collection="col-vis", period="2026-03")
                expected_sha = sha256_hex(canonical_json({
                    "name": "nightly",
                    "collection": "col-vis",
                    "period": "2026-03",
                    "width": snap1["width"],
                    "lines": snap1["lines"],
                    "cellWidths": snap1["cellWidths"],
                }))
                assert_eq(snap1["sha256"], expected_sha, "snapshot canonical sha256")
                assert_eq(snap1["cellWidths"], [cell_len(ln) for ln in snap1["lines"]], "cellWidths match cell_len")
                # Identical diff -> equal True
                d_eq = eng.diff_layout_snapshots(snap1["id"], snap1)
                assert_eq((d_eq["equal"], d_eq["widthChanged"], d_eq["addedLines"], d_eq["removedLines"], d_eq["changedLines"], d_eq["maxCellDelta"]), (True, False, 0, 0, [], 0), "identical diff")
                # Modified spec + width -> visual regression detected
                s2_spec = sample_spec(width=50)
                s2_spec["sections"][2]["body"] = "Regression detected in panel body!"
                snap2 = eng.capture_layout_snapshot("nightly-v2", s2_spec, collection="col-vis", period="2026-03")
                # Reload from data_dir to verify snapshot persistence
                eng2, _, _ = make_engine(data_dir=tmp)
                diff = eng2.diff_layout_snapshots(snap1["id"], snap2["id"], width=60)
                assert_eq((diff["equal"], diff["widthChanged"]), (False, True), "regression detected")
                assert_true(len(diff["changedLines"]) >= 1 and diff["maxCellDelta"] >= 0, "changedLines populated")
                assert_true(isinstance(diff["diffOutput"], str) and len(diff["diffOutput"]) > 0, "diffOutput non-empty")
                for ln in diff["diffOutput"].splitlines():
                    assert_true(cell_len(ln) <= 60, f"diffOutput line >60 cells: {cell_len(ln)}")
                # Validation errors
                assert_raises_code(ReportError, "SNAPSHOT_NOT_FOUND", lambda: eng2.diff_layout_snapshots("snap_missing", snap1["id"]), "missing snapshot")
                assert_raises_code(ReportError, "INVALID_PERIOD", lambda: eng2.capture_layout_snapshot("x", s1_spec, period="2026-99"), "bad period")
                assert_raises_code(ReportError, "INVALID_REQUEST", lambda: eng2.capture_layout_snapshot(" ", s1_spec), "blank name")
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
        results.append(run_check("17A", c17a))

    elif TASK_ID == "task-18":
        def c18a():
            ret_doc = read_file("docs/retention-policy.md").lower()
            assert_true("6" in ret_doc and "24" in ret_doc and "legal hold" in ret_doc, "retention-policy.md documents 6/24 months and legal holds")
            tmp = tempfile.mkdtemp(prefix="dtb-auditrich-ret-")
            try:
                eng, _, _ = make_engine(data_dir=tmp)
                # Validation
                assert_raises_code(ReportError, "INVALID_PERIOD", lambda: eng.create_legal_hold("col-s", "bad", "r", "c"), "bad hold period")
                assert_raises_code(ReportError, "INVALID_REQUEST", lambda: eng.create_legal_hold("col-s", "2025-10", " ", "c"), "blank hold reason")
                assert_raises_code(ReportError, "INVALID_TIER", lambda: eng.run_retention_sweep("col-s", "2026-06", tier="gold"), "invalid tier")
                # Standard collection (6-month window): asOf 2026-06
                # 2025-09 (9m, sealed, unheld) -> PURGE
                # 2025-10 (8m, sealed, held) -> SKIP HELD
                # 2025-08 (10m, open) -> SKIP OPEN
                # 2026-01 (5m <= 6m, sealed) -> KEEP
                spec = sample_spec(width=50)
                eng.capture_layout_snapshot("s-old", spec, collection="col-s", period="2025-09")
                eng.seal_period("col-s", "2025-09")
                eng.capture_layout_snapshot("s-held", spec, collection="col-s", period="2025-10")
                eng.seal_period("col-s", "2025-10")
                eng.capture_layout_snapshot("s-open", spec, collection="col-s", period="2025-08")
                s_keep = eng.capture_layout_snapshot("s-recent", spec, collection="col-s", period="2026-01")
                b_keep = eng.archive_artifacts("col-s", [{"id": "bk-1", "exporter": "Rich-HTML", "sha256": sha256_hex("bk-1"), "byteLength": 300}], period="2026-01")
                eng.seal_period("col-s", "2026-01")
                hold = eng.create_legal_hold("col-s", "2025-10", "regulatory review", "counsel@auditrich.internal")
                assert_eq(hold["active"], True, "hold active True")
                sw1 = eng.run_retention_sweep("col-s", "2026-06", tier="standard")
                assert_eq((sw1["retentionMonths"], sw1["purgedPeriods"], sw1["purgedRecordCount"]), (6, ["2025-09"], 1), "standard sweep purges 2025-09")
                assert_eq((sw1["skippedHeldPeriods"], sw1["skippedOpenPeriods"]), (["2025-10"], ["2025-08"]), "held & open skipped")
                # Reload persistence check + cross-collection hold release 404 + release & re-sweep
                eng2, _, _ = make_engine(data_dir=tmp)
                sw_re = eng2.run_retention_sweep("col-s", "2026-06", tier="standard")
                assert_eq((sw_re["purgedPeriods"], sw_re["skippedHeldPeriods"]), ([], ["2025-10"]), "purge & hold persisted across reload")
                assert_raises_code(ReportError, "NOT_FOUND", lambda: eng2.release_legal_hold(hold["id"], "col-other"), "cross-collection hold release denied")
                rel = eng2.release_legal_hold(hold["id"], "col-s")
                assert_eq(rel["active"], False, "hold released")
                sw2 = eng2.run_retention_sweep("col-s", "2026-06", tier="standard")
                assert_eq((sw2["purgedPeriods"], sw2["purgedRecordCount"]), (["2025-10"], 1), "released hold purged on re-sweep")
                # Regulated tier (24-month window)
                eng2.capture_layout_snapshot("r-12m", spec, collection="col-reg", period="2025-06")
                eng2.seal_period("col-reg", "2025-06")
                eng2.capture_layout_snapshot("r-25m", spec, collection="col-reg", period="2024-05")
                eng2.seal_period("col-reg", "2024-05")
                sw_reg = eng2.run_retention_sweep("col-reg", "2026-06", tier="regulated")
                assert_eq((sw_reg["retentionMonths"], sw_reg["purgedPeriods"]), (24, ["2024-05"]), "regulated 24m keeps 12m, purges 25m")
                # Canonical compliance bundle export + collection isolation
                cb = eng2.export_compliance_bundle("col-s", "2026-01")
                body = dict(cb)
                chk = body.pop("checksumSha256", None)
                assert_true(isinstance(chk, str) and len(chk) == 64, "64-char sha256")
                assert_eq(chk, sha256_hex(canonical_json(body)), "canonical compliance checksum verified")
                assert_eq((body["collection"], body["period"], body["sealed"], body["profileSchemaVersion"]), ("col-s", "2026-01", True, 2), "compliance metadata")
                assert_eq(body["activeExporters"], ["Rich-HTML", "Rich-SVG", "Rich-JSONL"], "compliance activeExporters")
                assert_eq(len(body["snapshots"]), 1, "1 retained snapshot in 2026-01")
                assert_eq(len(body["bundles"]), 1, "1 retained archive bundle in 2026-01")
                assert_eq(body["totals"], {"snapshotCount": 1, "bundleCount": 1, "totalBytes": s_keep["byteLength"] + 300}, "compliance totals")
                # Cross-collection isolation
                cb_other = eng2.export_compliance_bundle("col-other", "2026-01")
                assert_eq((cb_other["sealed"], cb_other["totals"]), (False, {"snapshotCount": 0, "bundleCount": 0, "totalBytes": 0}), "compliance bundle collection-isolated")
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
        results.append(run_check("18A", c18a))

    print(json.dumps(results))

if __name__ == "__main__":
    main()
`;

/** @type {import('../../../schemas/graders.d.ts').RunTaskAssertions} */
export async function runTaskAssertions({ repoDir, taskId, evaluatedAtTaskId }) {
  const pythonBin = pickPython();
  if (!pythonBin) {
    return [{ id: `${taskId.replace('task-', '')}A`, taskId, passed: false, message: 'Python >= 3.10 not found' }];
  }
  const evalOrder = resolveEvaluatedOrder(repoDir, taskId, evaluatedAtTaskId);
  const res = spawnSync(pythonBin, ['-B', '-', taskId, String(evalOrder), repoDir], {
    input: PY_HARNESS,
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: repoDir, NO_COLOR: '1' },
  });
  if (res.status !== 0) {
    return [{ id: `${taskId.replace('task-', '')}A`, taskId, passed: false, message: (res.stderr || res.stdout || `Python exited ${res.status}`).trim().slice(0, 500) }];
  }
  try {
    const parsed = JSON.parse(res.stdout.trim());
    if (!Array.isArray(parsed)) throw new Error('Expected JSON array');
    return parsed;
  } catch (err) {
    return [{ id: `${taskId.replace('task-', '')}A`, taskId, passed: false, message: `Invalid assertion output: ${err?.message ?? String(err)}` }];
  }
}
