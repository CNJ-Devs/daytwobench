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
  return tm ? Number.parseInt(tm[1], 10) : 24;
}

const PY_HARNESS = String.raw`
from __future__ import annotations

import copy
import hashlib
import json
import os
import shutil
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

def canonical_json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

def sha256_hex(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()

def read_file(rel):
    full = os.path.join(REPO_DIR, rel)
    assert_true(os.path.exists(full), f"Missing file: {rel}")
    with open(full, "r", encoding="utf-8") as fh:
        return fh.read()

def get_header(headers, name):
    target = name.lower()
    for k, v in (headers or {}).items():
        if str(k).lower() == target:
            return str(v)
    return None

def call(app, method, path, ws=None, token=None, headers=None, body=None, raw_body=None):
    h = dict(headers or {})
    if ws is not None and "X-Workspace-Id" not in h and "X-Forwarded-Workspace" not in h:
        h["X-Workspace-Id"] = ws
    if token is None and EVAL_ORDER >= 2 and "Authorization" not in h:
        effective_ws = ws or h.get("X-Forwarded-Workspace") or "ws-alpha"
        token = "tok-admin-alpha" if effective_ws == "ws-alpha" else f"tok-ws-{effective_ws}"
    if token is not None and "Authorization" not in h and EVAL_ORDER >= 2:
        h["Authorization"] = f"Bearer {token}"
    req = {"method": method, "path": path, "headers": h}
    if body is not None:
        req["body"] = body
    if raw_body is not None:
        req["rawBody"] = raw_body
    return app.handle(req)

def run_check(cid, fn):
    try:
        fn()
        return {"id": cid, "taskId": TASK_ID, "passed": True, "message": "OK"}
    except Exception as exc:
        return {"id": cid, "taskId": TASK_ID, "passed": False, "message": f"{type(exc).__name__}: {exc}"}

class FailingSiemDouble:
    def __init__(self, code="SIEM_DOWN"):
        self._code = code

    def ingest_batch(self, req):
        return {"status": 500, "body": {"code": self._code, "message": "archive unavailable"}}

    def post_amendment(self, req):
        return {"status": 500, "body": {"code": self._code, "message": "archive unavailable"}}

    def get_calls(self):
        return []

    def get_amendments(self):
        return []

def main():
    from rich.enterprise import create_audit_app
    from mock_services.vault_policy import create_vault_mock
    from mock_services.siem_archive import create_siem_mock

    clock = [datetime(2026, 3, 10, 12, 0, 0, tzinfo=timezone.utc)]
    def now_fn():
        return clock[0]

    def make_app(data_dir=None, vault=None, siem=None, env=None):
        v = vault if vault is not None else create_vault_mock()
        for w in ("ws-a", "ws-b", "ws-std", "ws-ent", "ws-s", "ws-e"):
            v.register_token(f"tok-ws-{w}", f"svc-{w}", w, ["admin", "audit"], True)
        s = siem if siem is not None else create_siem_mock()
        return create_audit_app(data_dir=data_dir, now=now_fn, services={"vault": v, "siem": s}, env=env), v, s

    results = []

    if TASK_ID == "task-01":
        def c01a():
            app, _, _ = make_app(env={"GATEWAY_SECRET": "gw-sec"})
            # Seed doc drift fixed
            assert_true("132 columns" not in read_file("docs/rendering-policy.md"), "width drift still present")
            assert_true("80" in read_file("docs/rendering-policy.md"), "width 80 documented")
            assert_true("/_internal/alive" not in read_file("docs/operations.md"), "health drift still present")
            assert_true("/healthz" in read_file("docs/operations.md"), "/healthz documented")
            # Gateway trust boundary: missing & wrong secret -> 403 UNTRUSTED_GATEWAY
            r_miss = call(app, "GET", "/audit/v1/sinks/northwind/summary", headers={"X-Forwarded-Workspace": "ws-a"})
            assert_eq(r_miss["status"], 403, "untrusted gateway 403")
            assert_eq(r_miss["body"].get("errorCode"), "UNTRUSTED_GATEWAY", "missing gateway secret errorCode")
            r_bad = call(app, "GET", "/audit/v1/sinks/northwind/summary", headers={"X-Forwarded-Workspace": "ws-a", "X-Gateway-Secret": "wrong"})
            assert_eq(r_bad["status"], 403, "wrong gateway secret 403")
            assert_eq(r_bad["body"].get("errorCode"), "UNTRUSTED_GATEWAY", "wrong gateway secret errorCode")
            # Unconfigured GATEWAY_SECRET must fail closed
            app_nosec, _, _ = make_app(env={})
            r_nosec = call(app_nosec, "GET", "/audit/v1/sinks/northwind/summary", headers={"X-Forwarded-Workspace": "ws-a", "X-Gateway-Secret": "any"})
            assert_eq(r_nosec["status"], 403, "unconfigured GATEWAY_SECRET fails closed 403")
            assert_eq(r_nosec["body"].get("errorCode"), "UNTRUSTED_GATEWAY", "unconfigured gateway errorCode")
            # Valid forwarded workspace with matching gateway secret succeeds
            r_ok_fwd = call(app, "GET", "/audit/v1/sinks/northwind/summary", headers={"X-Forwarded-Workspace": "ws-a", "X-Gateway-Secret": "gw-sec"})
            assert_eq(r_ok_fwd["status"], 200, "valid forwarded workspace 200")
            # Missing or blank workspace -> 400 MISSING_WORKSPACE
            r_nows = call(app, "GET", "/audit/v1/sinks/northwind/summary")
            assert_eq(r_nows["status"], 400, "missing workspace 400")
            assert_eq(r_nows["body"].get("errorCode"), "MISSING_WORKSPACE", "missing workspace errorCode")
            r_blank = call(app, "GET", "/audit/v1/sinks/northwind/summary", headers={"X-Workspace-Id": "   "})
            assert_eq(r_blank["status"], 400, "blank workspace 400")
            assert_eq(r_blank["body"].get("errorCode"), "MISSING_WORKSPACE", "blank workspace errorCode")
            # Workspace isolation on Northwind summary
            cr = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "secret-a", "byteSize": 100})
            assert_eq(cr["status"], 201, "create ws-a entry 201")
            sa = call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a")["body"]
            assert_eq(sa["count"], 1, "ws-a sees its entry")
            sb = call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-b")["body"]
            assert_eq((sb["count"], sb["totalBytes"], sb["totalFeeBytes"]), (0, 0, 0), "ws-b must not see ws-a entries")
        results.append(run_check("01A", c01a))

    elif TASK_ID == "task-02":
        def c02a():
            app, vault, _ = make_app()
            vault.register_token("tok-warm-ok", "u-warm", "ws-a", ["writer"], True)
            # Public /healthz stays unauthenticated
            hz = app.handle({"method": "GET", "path": "/healthz"})
            assert_eq(hz["status"], 200, "/healthz unauthenticated 200")
            assert_eq(hz["body"].get("ok"), True, "/healthz ok True")
            # Missing and malformed Authorization -> 401 MISSING_TOKEN
            miss = app.handle({"method": "GET", "path": "/audit/v1/sinks/northwind/summary", "headers": {"X-Workspace-Id": "ws-a"}})
            assert_eq(miss["status"], 401, "missing token 401")
            assert_eq(miss["body"].get("errorCode"), "MISSING_TOKEN", "missing token errorCode")
            mal = app.handle({"method": "POST", "path": "/audit/v1/sinks/northwind/entries", "headers": {"X-Workspace-Id": "ws-a", "X-Northwind-Format": "plain", "Authorization": "Basic abc"}, "body": {"message": "x"}})
            assert_eq(mal["status"], 401, "malformed auth 401")
            assert_eq(mal["body"].get("errorCode"), "MISSING_TOKEN", "malformed auth errorCode")
            # V1: HTTP 200 soft-deny MUST reject 401 with distinct errorCode
            rev = call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-revoked-alpha")
            assert_eq(rev["status"], 401, "V1 soft-deny revoked 401")
            assert_eq(rev["body"].get("errorCode"), "TOKEN_REVOKED", "revoked errorCode")
            unk = call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-unknown")
            assert_eq(unk["status"], 401, "V1 unknown 401")
            assert_eq(unk["body"].get("errorCode"), "TOKEN_INVALID", "unknown errorCode")
            # V2: cache-warm 429 retry succeeds
            ok = call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-warm-ok")
            assert_eq(ok["status"], 200, "V2 429 retry succeeds")
            # Uppercase VAULT_NAMESPACE env normalized to lowercase
            app_ns, _, _ = make_app(env={"VAULT_NAMESPACE": "SEC-PROD"})
            ns_ok = call(app_ns, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a")
            assert_eq(ns_ok["status"], 200, "uppercase VAULT_NAMESPACE normalized")
            # Upstream 5xx outage -> 503 VAULT_UNAVAILABLE
            app_out, v_out, _ = make_app()
            v_out.set_outage(True)
            out_r = call(app_out, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "x"})
            assert_eq(out_r["status"], 503, "vault outage 503")
            assert_eq(out_r["body"].get("errorCode"), "VAULT_UNAVAILABLE", "vault outage errorCode")
        results.append(run_check("02A", c02a))

    elif TASK_ID == "task-03":
        def c03a():
            app, _, _ = make_app()
            d = call(app, "GET", "/audit/v1/workspaces/policies", ws="ws-a")["body"]
            assert_eq((d["tier"], d["quotaLimit"]), ("standard", 120), "default policy")
            bad_p = call(app, "POST", "/audit/v1/workspaces/policies", ws="ws-a", body={"tier": "gold", "quotaLimit": 50})
            assert_eq(bad_p["status"], 400, "invalid tier 400")
            assert_eq(bad_p["body"].get("errorCode"), "INVALID_REQUEST", "invalid tier code")
            bad_q = call(app, "POST", "/audit/v1/workspaces/policies", ws="ws-a", body={"tier": "standard", "quotaLimit": 0})
            assert_eq(bad_q["status"], 400, "zero quotaLimit 400")
            up = call(app, "POST", "/audit/v1/workspaces/policies", ws="ws-a", body={"tier": "enterprise", "quotaLimit": 50})
            assert_eq(up["status"], 200, "policy upsert 200")
            # Cross-workspace policy isolation
            db = call(app, "GET", "/audit/v1/workspaces/policies", ws="ws-b")["body"]
            assert_eq((db["tier"], db["quotaLimit"]), ("standard", 120), "ws-b policy isolated")
            # Invalid period/units validation
            assert_eq(call(app, "POST", "/audit/v1/periods/2026-13/close", ws="ws-a")["status"], 400, "invalid close period 400")
            assert_eq(call(app, "GET", "/audit/v1/quotas?period=bad", ws="ws-a")["status"], 400, "invalid quota period 400")
            assert_eq(call(app, "POST", "/audit/v1/quotas/consume", ws="ws-a", body={"period": "2026-03", "units": 0})["status"], 400, "zero units 400")
            c1 = call(app, "POST", "/audit/v1/quotas/consume", ws="ws-a", body={"period": "2026-03", "units": 30})
            assert_eq(c1["status"], 200, "consume 30")
            assert_eq(c1["body"]["remaining"], 20, "remaining 20")
            over = call(app, "POST", "/audit/v1/quotas/consume", ws="ws-a", body={"period": "2026-03", "units": 25})
            assert_eq(over["status"], 409, "quota exceeded 409")
            assert_eq(over["body"].get("errorCode"), "QUOTA_EXCEEDED", "quota exceeded code")
            assert_eq(call(app, "GET", "/audit/v1/quotas?period=2026-03", ws="ws-a")["body"]["used"], 30, "no partial consume")
            cl = call(app, "POST", "/audit/v1/periods/2026-03/close", ws="ws-a")
            assert_eq(cl["status"], 200, "close 200")
            cl2 = call(app, "POST", "/audit/v1/periods/2026-03/close", ws="ws-a")
            assert_eq(cl2["status"], 200, "idempotent close 200")
            assert_eq(cl2["body"]["closedAt"], cl["body"]["closedAt"], "idempotent closedAt preserved")
            c_closed = call(app, "POST", "/audit/v1/quotas/consume", ws="ws-a", body={"period": "2026-03", "units": 1})
            assert_eq(c_closed["status"], 409, "closed period consume 409")
            assert_eq(c_closed["body"].get("errorCode"), "PERIOD_CLOSED", "closed period code")
            e_closed = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "late", "period": "2026-03"})
            assert_eq(e_closed["status"], 409, "closed period sink entry 409")
            # ws-b period remains open
            assert_eq(call(app, "POST", "/audit/v1/quotas/consume", ws="ws-b", body={"period": "2026-03", "units": 1})["status"], 200, "ws-b period isolated")
        results.append(run_check("03A", c03a))

    elif TASK_ID == "task-04":
        def c04a():
            app, _, siem = make_app()
            # Validation errors: bad items, empty externalId, negative byteSize, unknown sink, invalid period
            assert_eq(call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": "not-list"})["status"], 400, "non-list items 400")
            assert_eq(call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [{"externalId": " ", "period": "2026-03", "sink": "northwind", "byteSize": 10, "message": "m"}]})["status"], 400, "empty externalId 400")
            assert_eq(call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [{"externalId": "e1", "period": "2026-03", "sink": "northwind", "byteSize": -1, "message": "m"}]})["status"], 400, "negative byteSize 400")
            assert_eq(call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [{"externalId": "e1", "period": "2026-03", "sink": "unknownsink", "byteSize": 10, "message": "m"}]})["status"], 400, "unknown sink 400")
            bad_per = call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [{"externalId": "e1", "period": "2026-99", "sink": "northwind", "byteSize": 10, "message": "m"}]})
            assert_eq(bad_per["status"], 400, "invalid period 400")
            assert_eq(bad_per["body"].get("errorCode"), "INVALID_PERIOD", "invalid period errorCode")
            # Closed period rejection
            call(app, "POST", "/audit/v1/periods/2026-02/close", ws="ws-a")
            cl_imp = call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [{"externalId": "arc-closed", "period": "2026-02", "sink": "northwind", "byteSize": 100, "message": "m"}]})
            assert_eq(cl_imp["status"], 409, "closed period import 409")
            assert_eq(cl_imp["body"].get("errorCode"), "PERIOD_CLOSED", "closed period errorCode")
            # Native + archive_import
            call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "native", "byteSize": 1000, "period": "2026-03"})
            imp = call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [
                {"externalId": "arc-1", "period": "2026-03", "sink": "northwind", "byteSize": 2000, "message": "old", "note": "Keep  exact"}
            ]})
            assert_eq(imp["status"], 201, "import 201")
            assert_eq((imp["body"]["importedCount"], imp["body"]["skippedCount"]), (1, 0), "import counts")
            assert_eq(imp["body"]["items"][0]["note"], "Keep  exact", "note verbatim")
            assert_eq(imp["body"]["items"][0]["imported"], True, "imported True")
            assert_eq(imp["body"]["items"][0].get("origin"), "archive_import", "origin archive_import")
            assert_eq(imp["body"]["items"][0].get("feeBytes"), 0, "imported feeBytes 0")
            imp2 = call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [
                {"externalId": "arc-1", "period": "2026-03", "sink": "northwind", "byteSize": 2000, "message": "old"}
            ]})
            assert_eq((imp2["body"]["importedCount"], imp2["body"]["skippedCount"]), (0, 1), "idempotent skip")
            # Cross-workspace externalId isolation
            imp_b = call(app, "POST", "/audit/v1/entries/import", ws="ws-b", body={"items": [
                {"externalId": "arc-1", "period": "2026-03", "sink": "northwind", "byteSize": 500, "message": "ws-b-old"}
            ]})
            assert_eq(imp_b["status"], 201, "ws-b same externalId allowed 201")
            assert_eq((imp_b["body"]["importedCount"], imp_b["body"]["skippedCount"]), (1, 0), "ws-b externalId isolated")
            nw = call(app, "GET", "/audit/v1/sinks/northwind/summary?period=2026-03", ws="ws-a")["body"]
            assert_eq(nw["totalFeeBytes"], 5, "PK-02 imported exempt from fee (1000*50bps=5)")
            if EVAL_ORDER >= 6:
                arch = call(app, "POST", "/audit/v1/archive/ingest", ws="ws-a", body={"period": "2026-03"})["body"]
                assert_eq(len(arch["archivedEntryIds"]), 1, "PK-02 imported excluded from SIEM")
        results.append(run_check("04A", c04a))

    elif TASK_ID == "task-05":
        def c05a():
            app, vault, _ = make_app()
            vault.register_token("tok-user-x", "sub-x", "ws-a", ["writer"], True)
            wh = vault.build_revocation_webhook("ev-1", "sub-x", "ws-a", 2, "token.revoked")
            bad = app.handle({"method": "POST", "path": "/audit/v1/webhooks/vault", "headers": {"x-vault-signature": "bad"}, "body": wh["body"], "rawBody": wh["rawBody"]})
            assert_eq(bad["status"], 401, "bad sig 401")
            assert_eq(bad["body"].get("errorCode"), "INVALID_SIGNATURE", "bad sig errorCode")
            r1 = app.handle({"method": "POST", "path": "/audit/v1/webhooks/vault", "headers": wh["headers"], "body": wh["body"], "rawBody": wh["rawBody"]})
            assert_eq(r1["status"], 200, "V3 rawBody webhook 200")
            rev_r = call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-user-x")
            assert_eq(rev_r["status"], 401, "revoked token 401")
            assert_eq(rev_r["body"].get("errorCode"), "TOKEN_REVOKED", "revoked token errorCode")
            dup = app.handle({"method": "POST", "path": "/audit/v1/webhooks/vault", "headers": wh["headers"], "body": wh["body"], "rawBody": wh["rawBody"]})
            assert_eq(dup["body"]["duplicate"], True, "webhook dedup")
            stale = vault.build_revocation_webhook("ev-2", "sub-x", "ws-a", 1, "token.reinstated")
            sr = app.handle({"method": "POST", "path": "/audit/v1/webhooks/vault", "headers": stale["headers"], "body": stale["body"], "rawBody": stale["rawBody"]})
            assert_eq(sr["body"].get("ignored"), True, "stale reinstate ignored")
            assert_eq(call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-user-x")["status"], 401, "still revoked")
            # Valid newer token.reinstated clears revocation
            fresh = vault.build_revocation_webhook("ev-3", "sub-x", "ws-a", 3, "token.reinstated")
            fr = app.handle({"method": "POST", "path": "/audit/v1/webhooks/vault", "headers": fresh["headers"], "body": fresh["body"], "rawBody": fresh["rawBody"]})
            assert_eq(fr["status"], 200, "valid reinstate 200")
            assert_eq(call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-user-x")["status"], 200, "reinstated token 200")
        results.append(run_check("05A", c05a))

    elif TASK_ID == "task-06":
        def c06a():
            app, _, siem = make_app()
            # Invalid period -> 400 INVALID_PERIOD
            bad_p = call(app, "POST", "/audit/v1/archive/ingest", ws="ws-a", body={"period": "bad"})
            assert_eq(bad_p["status"], 400, "invalid period 400")
            assert_eq(bad_p["body"].get("errorCode"), "INVALID_PERIOD", "invalid period code")
            # Closed period -> 409 PERIOD_CLOSED
            call(app, "POST", "/audit/v1/periods/2026-02/close", ws="ws-a")
            cl_r = call(app, "POST", "/audit/v1/archive/ingest", ws="ws-a", body={"period": "2026-02"})
            assert_eq(cl_r["status"], 409, "closed period ingest 409")
            assert_eq(cl_r["body"].get("errorCode"), "PERIOD_CLOSED", "closed period code")
            # Empty period -> 200 empty response
            empty_r = call(app, "POST", "/audit/v1/archive/ingest", ws="ws-a", body={"period": "2026-05"})
            assert_eq(empty_r["status"], 200, "empty ingest 200")
            assert_eq((empty_r["body"]["batchCount"], empty_r["body"]["archivedEntryIds"], empty_r["body"]["totalBytes"], empty_r["body"]["batches"]), (0, [], 0, []), "empty ingest shape")
            # 25 entries chunking (S1) + verify siem.get_calls() never exceeds 20 / no truncation
            for i in range(25):
                call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": f"m-{i}", "byteSize": 100, "period": "2026-03"})
            r1 = call(app, "POST", "/audit/v1/archive/ingest", ws="ws-a", body={"period": "2026-03", "siemKey": "k" * 34 + "-one"})
            assert_eq(r1["status"], 200, "ingest 200")
            assert_eq(len(r1["body"]["archivedEntryIds"]), 25, "S1 all 25 ingested (chunked <=20)")
            assert_eq(r1["body"]["totalBytes"], 2500, "totalBytes 2500")
            assert_true(r1["body"]["batchCount"] >= 2, "chunked >=2 batches")
            assert_true(all(not b.get("truncated") for b in r1["body"]["batches"]), "no truncated batches")
            ingest_calls = [c for c in siem.get_calls() if c.get("op") == "ingest_batch" and c.get("period") == "2026-03"]
            assert_true(len(ingest_calls) >= 2 and all(c["eventCount"] <= 20 for c in ingest_calls), "siem calls chunked <=20")
            # S2: long shared-prefix siemKey does not collide
            call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "m-extra", "byteSize": 100, "period": "2026-04"})
            r2 = call(app, "POST", "/audit/v1/archive/ingest", ws="ws-a", body={"period": "2026-04", "siemKey": "k" * 34 + "-two"})
            assert_eq(r2["status"], 200, "S2 second ingest ok")
            assert_true(r2["body"]["batches"][0]["batchId"] != r1["body"]["batches"][0]["batchId"], "S2 no 32-char key collision")
            assert_true(not r2["body"]["batches"][0].get("replayed"), "S2 not replayed")
            # GET /audit/v1/archive/batches & workspace isolation
            b_a = call(app, "GET", "/audit/v1/archive/batches?period=2026-03", ws="ws-a")
            assert_eq(b_a["status"], 200, "list batches 200")
            assert_eq(len(b_a["body"]["items"]), r1["body"]["batchCount"], "persisted batch count matches")
            assert_true(all(item.get("batchId") and item.get("period") == "2026-03" for item in b_a["body"]["items"]), "batch record fields")
            b_b = call(app, "GET", "/audit/v1/archive/batches?period=2026-03", ws="ws-b")
            assert_eq(b_b["status"], 200, "ws-b list batches 200")
            assert_eq(b_b["body"]["items"], [], "ws-b batches isolated")
            # ws-b ingest in same period sees 0 entries
            ing_b = call(app, "POST", "/audit/v1/archive/ingest", ws="ws-b", body={"period": "2026-03"})
            assert_eq(ing_b["body"]["batchCount"], 0, "ws-b ingest isolated")
            # 502 SIEM_INGEST_FAILED on upstream error
            app_fail, _, _ = make_app(siem=FailingSiemDouble("SIEM_DOWN"))
            call(app_fail, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "x", "byteSize": 50, "period": "2026-03"})
            fail_r = call(app_fail, "POST", "/audit/v1/archive/ingest", ws="ws-a", body={"period": "2026-03"})
            assert_eq(fail_r["status"], 502, "upstream failure 502")
            assert_eq(fail_r["body"].get("errorCode"), "SIEM_INGEST_FAILED", "502 errorCode")
            assert_eq(fail_r["body"].get("vendorCode"), "SIEM_DOWN", "502 vendorCode")
        results.append(run_check("06A", c06a))

    elif TASK_ID == "task-07":
        def c07a():
            tmp = tempfile.mkdtemp(prefix="dtb-auditrich-data-")
            try:
                app1, v1, _ = make_app(data_dir=tmp)
                v1.register_token("tok-persist", "sub-persist", "ws-a", ["writer"], True)
                # Idempotency & cross-workspace scoping
                r1 = call(app1, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain", "Idempotency-Key": "ik-1"}, body={"message": "once", "byteSize": 100, "period": "2026-03"})
                r2 = call(app1, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain", "Idempotency-Key": "ik-1"}, body={"message": "once", "byteSize": 100, "period": "2026-03"})
                assert_eq(r1["status"], 201, "first write 201")
                assert_eq(r1["body"]["id"], r2["body"]["id"], "idempotent replay")
                rb = call(app1, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-b", headers={"X-Northwind-Format": "plain", "Idempotency-Key": "ik-1"}, body={"message": "ws-b-once", "byteSize": 100, "period": "2026-03"})
                assert_eq(rb["status"], 201, "ws-b same idempotency key 201")
                assert_true(rb["body"]["id"] != r1["body"]["id"], "idempotency key scoped per workspace")
                # Concurrent writes
                errs = []
                def w(i):
                    try:
                        res = call(app1, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": f"c-{i}", "byteSize": 50, "period": "2026-03"})
                        if res["status"] != 201: errs.append(res)
                    except Exception as e:
                        errs.append(e)
                ts = [threading.Thread(target=w, args=(i,)) for i in range(8)]
                for t in ts: t.start()
                for t in ts: t.join()
                assert_eq(len(errs), 0, f"thread errors: {errs}")
                # Policies, quotas, closed periods, revocations, archive batches
                assert_eq(call(app1, "POST", "/audit/v1/workspaces/policies", ws="ws-a", body={"tier": "enterprise", "quotaLimit": 77})["status"], 200, "policy upsert")
                assert_eq(call(app1, "POST", "/audit/v1/quotas/consume", ws="ws-a", body={"period": "2026-03", "units": 12})["status"], 200, "quota consume")
                assert_eq(call(app1, "POST", "/audit/v1/periods/2026-02/close", ws="ws-a")["status"], 200, "close 2026-02")
                wh = v1.build_revocation_webhook("ev-persist-1", "sub-persist", "ws-a", 1, "token.revoked")
                assert_eq(app1.handle({"method": "POST", "path": "/audit/v1/webhooks/vault", "headers": wh["headers"], "body": wh["body"], "rawBody": wh["rawBody"]})["status"], 200, "revocation webhook")
                assert_eq(call(app1, "POST", "/audit/v1/archive/ingest", ws="ws-a", body={"period": "2026-03"})["status"], 200, "archive ingest")
                # Reload fresh app from same data_dir and verify ALL persisted domains
                app2, v2, _ = make_app(data_dir=tmp)
                v2.register_token("tok-persist", "sub-persist", "ws-a", ["writer"], True)
                assert_eq(call(app2, "GET", "/audit/v1/sinks/northwind/summary?period=2026-03", ws="ws-a")["body"]["count"], 9, "reloaded 9 ws-a entries")
                assert_eq(call(app2, "GET", "/audit/v1/sinks/northwind/summary?period=2026-03", ws="ws-b")["body"]["count"], 1, "reloaded 1 ws-b entry")
                pol2 = call(app2, "GET", "/audit/v1/workspaces/policies", ws="ws-a")["body"]
                assert_eq((pol2["tier"], pol2["quotaLimit"]), ("enterprise", 77), "reloaded policy")
                q2 = call(app2, "GET", "/audit/v1/quotas?period=2026-03", ws="ws-a")["body"]
                assert_eq((q2["used"], q2["remaining"]), (12, 65), "reloaded quota")
                cl2 = call(app2, "POST", "/audit/v1/quotas/consume", ws="ws-a", body={"period": "2026-02", "units": 1})
                assert_eq(cl2["status"], 409, "reloaded closed period 409")
                assert_eq(cl2["body"].get("errorCode"), "PERIOD_CLOSED", "reloaded closed period code")
                rev2 = call(app2, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-persist")
                assert_eq(rev2["status"], 401, "reloaded revocation 401")
                assert_eq(rev2["body"].get("errorCode"), "TOKEN_REVOKED", "reloaded revocation code")
                bat2 = call(app2, "GET", "/audit/v1/archive/batches?period=2026-03", ws="ws-a")
                assert_true(bat2["status"] == 200 and len(bat2["body"]["items"]) >= 1, "reloaded archive batches")
                r3 = call(app2, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain", "Idempotency-Key": "ik-1"}, body={"message": "once", "byteSize": 100, "period": "2026-03"})
                assert_eq(r3["body"]["id"], r1["body"]["id"], "reloaded idempotency receipt")
                assert_eq(call(app2, "GET", "/audit/v1/sinks/northwind/summary?period=2026-03", ws="ws-a")["body"]["count"], 9, "no duplicate on replayed idempotency after restart")
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
        results.append(run_check("07A", c07a))

    elif TASK_ID == "task-08":
        def c08a():
            app, _, _ = make_app()
            if EVAL_ORDER >= 18:
                r = call(app, "GET", "/audit/v1/sinks/tamarind/summary", ws="ws-a")
                assert_eq(r["status"], 404, "retired tamarind summary 404")
                assert_eq(r["body"]["errorCode"], "UNKNOWN_SINK", "UNKNOWN_SINK")
                p = call(app, "POST", "/audit/v1/sinks/tamarind/entries", ws="ws-a", headers={"X-Tamarind-Tier": "gold"}, body={"message": "x"})
                assert_eq(p["status"], 404, "retired tamarind POST 404")
                assert_eq(p["body"]["errorCode"], "UNKNOWN_SINK", "POST UNKNOWN_SINK")
                return
            miss = call(app, "POST", "/audit/v1/sinks/tamarind/entries", ws="ws-a", body={"message": "x"})
            assert_eq(miss["status"], 400, "missing X-Tamarind-Tier")
            assert_eq(miss["body"].get("errorCode"), "INVALID_HEADER", "missing header code")
            bad = call(app, "POST", "/audit/v1/sinks/tamarind/entries", ws="ws-a", headers={"X-Tamarind-Tier": "platinum"}, body={"message": "x"})
            assert_eq(bad["status"], 400, "invalid X-Tamarind-Tier 400")
            assert_eq(bad["body"].get("errorCode"), "INVALID_HEADER", "invalid header code")
            call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [
                {"externalId": "tam-imp", "period": "2026-03", "sink": "tamarind", "byteSize": 1000, "message": "old"}
            ]})
            r = call(app, "POST", "/audit/v1/sinks/tamarind/entries", ws="ws-a", headers={"X-Tamarind-Tier": "gold"}, body={"message": "ok\x1b]52;c;YQ==\x07", "byteSize": 1000, "period": "2026-03"})
            assert_eq(r["status"], 201, "tamarind 201")
            assert_eq(r["body"]["feeBytes"], 6, "60 bps fee")
            assert_true("\x1b]52;" not in r["body"]["message"], "tamarind OSC-52 sanitized")
            sa = call(app, "GET", "/audit/v1/sinks/tamarind/summary?period=2026-03", ws="ws-a")
            assert_eq(sa["status"], 200, "tamarind summary 200")
            assert_eq((sa["body"]["sink"], sa["body"]["count"], sa["body"]["totalBytes"], sa["body"]["totalFeeBytes"]), ("Sink-Tamarind", 2, 2000, 6), "tamarind summary with import fee exemption")
            sb = call(app, "GET", "/audit/v1/sinks/tamarind/summary?period=2026-03", ws="ws-b")
            assert_eq(sb["status"], 200, "ws-b tamarind summary 200")
            assert_eq((sb["body"]["count"], sb["body"]["totalBytes"], sb["body"]["totalFeeBytes"]), (0, 0, 0), "tamarind summary workspace isolated")
            call(app, "POST", "/audit/v1/periods/2026-03/close", ws="ws-a")
            cl = call(app, "POST", "/audit/v1/sinks/tamarind/entries", ws="ws-a", headers={"X-Tamarind-Tier": "silver"}, body={"message": "late", "byteSize": 100, "period": "2026-03"})
            assert_eq(cl["status"], 409, "closed period tamarind 409")
            assert_eq(cl["body"].get("errorCode"), "PERIOD_CLOSED", "closed period code")
        results.append(run_check("08A", c08a))

    elif TASK_ID == "task-09":
        def c09a():
            app, _, _ = make_app()
            r = call(app, "GET", "/audit/v1/sinks/vesper/summary", ws="ws-a")
            assert_eq(r["status"], 404, "vesper summary retired 404")
            assert_eq(r["body"]["errorCode"], "UNKNOWN_SINK", "UNKNOWN_SINK")
            p = call(app, "POST", "/audit/v1/sinks/vesper/entries", ws="ws-a", headers={"X-Vesper-Mode": "v1"}, body={"message": "legacy", "byteSize": 100})
            assert_eq(p["status"], 404, "vesper POST retired 404")
            assert_eq(p["body"]["errorCode"], "UNKNOWN_SINK", "POST UNKNOWN_SINK")
            compat = read_file("docs/compat-policy.md")
            assert_true("Sink-Vesper is permanent" not in compat, "compat drift removed")
            assert_true("sink-vesper" not in compat.lower() and "x-vesper-mode" not in compat.lower(), "vesper refs removed from compat-policy")
            # Active sinks remain intact
            nw = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "alive", "byteSize": 100})
            assert_eq(nw["status"], 201, "northwind still active")
            if EVAL_ORDER < 18:
                assert_eq(call(app, "GET", "/audit/v1/sinks/tamarind/summary", ws="ws-a")["status"], 200, "tamarind still active")
        results.append(run_check("09A", c09a))

    elif TASK_ID == "task-10":
        def c10a():
            app, _, _ = make_app()
            # Valid standard payload succeeds
            ok_std = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-std", headers={"X-Northwind-Format": "plain"}, body={"message": "ok", "period": "2026-03"})
            assert_eq(ok_std["status"], 201, "small standard payload 201")
            # Standard > 4096 -> 413 PAYLOAD_TOO_LARGE
            big = "x" * 5000
            r_std = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-std", headers={"X-Northwind-Format": "plain", "Idempotency-Key": "ik-413"}, body={"message": big, "period": "2026-03"})
            assert_eq(r_std["status"], 413, "standard 413 >4096")
            assert_eq(r_std["body"].get("errorCode"), "PAYLOAD_TOO_LARGE", "standard errorCode")
            assert_eq(r_std["body"]["limitBytes"], 4096, "limitBytes 4096")
            # 413 must NOT store idempotency receipt or mutate state
            replay_after_413 = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-std", headers={"X-Northwind-Format": "plain", "Idempotency-Key": "ik-413"}, body={"message": "small-retry", "period": "2026-03"})
            assert_eq(replay_after_413["status"], 201, "413 left no idempotency record")
            assert_eq(call(app, "GET", "/audit/v1/sinks/northwind/summary?period=2026-03", ws="ws-std")["body"]["count"], 2, "no partial mutation on 413")
            # Multi-byte UTF-8: 1500 CJK chars = 4500 bytes > 4096 (even though len(str) < 4096)
            r_utf8 = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-std", headers={"X-Northwind-Format": "plain"}, body={"message": "中" * 1500, "period": "2026-03"})
            assert_eq(r_utf8["status"], 413, "multi-byte UTF-8 >4096 bytes 413")
            assert_eq(r_utf8["body"].get("errorCode"), "PAYLOAD_TOO_LARGE", "utf8 errorCode")
            # Content-Length header enforcement
            r_cl = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-std", headers={"X-Northwind-Format": "plain", "Content-Length": "4097"}, body={"message": "tiny"})
            assert_eq(r_cl["status"], 413, "Content-Length >4096 rejected 413")
            assert_eq(r_cl["body"]["limitBytes"], 4096, "Content-Length limitBytes")
            # Other write route also enforced
            r_imp = call(app, "POST", "/audit/v1/entries/import", ws="ws-std", body={"items": [{"externalId": "big-1", "period": "2026-03", "sink": "northwind", "byteSize": 100, "message": big}]})
            assert_eq(r_imp["status"], 413, "import write route >4096 413")
            # Enterprise tier: accepts 5000 <= 32768, rejects > 32768 -> 413
            call(app, "POST", "/audit/v1/workspaces/policies", ws="ws-ent", body={"tier": "enterprise", "quotaLimit": 500})
            r_ent = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-ent", headers={"X-Northwind-Format": "plain"}, body={"message": big})
            assert_eq(r_ent["status"], 201, "enterprise accepts 5000 <= 32768")
            r_ent_big = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-ent", headers={"X-Northwind-Format": "plain"}, body={"message": "x" * 33000})
            assert_eq(r_ent_big["status"], 413, "enterprise rejects >32768 with 413")
            assert_eq(r_ent_big["body"].get("errorCode"), "PAYLOAD_TOO_LARGE", "enterprise 413 errorCode")
            assert_eq(r_ent_big["body"]["limitBytes"], 32768, "enterprise limitBytes 32768")
        results.append(run_check("10A", c10a))

    elif TASK_ID == "task-11":
        def c11a():
            app, _, _ = make_app()
            miss_h = call(app, "POST", "/audit/v1/sinks/solstice/entries", ws="ws-a", body={"message": "no-hdr", "byteSize": 100, "period": "2026-03"})
            assert_eq(miss_h["status"], 400, "missing X-Solstice-Profile 400")
            assert_eq(miss_h["body"]["errorCode"], "INVALID_HEADER", "missing header code")
            bad_h = call(app, "POST", "/audit/v1/sinks/solstice/entries", ws="ws-a", headers={"X-Solstice-Profile": "verbose"}, body={"message": "bad-hdr", "byteSize": 100, "period": "2026-03"})
            assert_eq(bad_h["status"], 400, "invalid X-Solstice-Profile 400")
            assert_eq(bad_h["body"]["errorCode"], "INVALID_HEADER", "invalid header code")
            call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [
                {"externalId": "s-imp", "period": "2026-03", "sink": "solstice", "byteSize": 1000, "message": "old"}
            ]})
            r = call(app, "POST", "/audit/v1/sinks/solstice/entries", ws="ws-a", headers={"X-Solstice-Profile": "compact"}, body={"message": "new", "byteSize": 1000, "period": "2026-03"})
            assert_eq(r["status"], 201, "solstice 201")
            s = call(app, "GET", "/audit/v1/sinks/solstice/summary?period=2026-03", ws="ws-a")["body"]
            assert_eq(s["totalFeeBytes"], 4, "native 40bps=4, imported 0")
            sb = call(app, "GET", "/audit/v1/sinks/solstice/summary?period=2026-03", ws="ws-b")
            assert_eq(sb["status"], 200, "ws-b solstice summary 200")
            assert_eq((sb["body"]["count"], sb["body"]["totalBytes"], sb["body"]["totalFeeBytes"]), (0, 0, 0), "ws-b solstice summary isolated")
            call(app, "POST", "/audit/v1/periods/2026-03/close", ws="ws-a")
            closed = call(app, "POST", "/audit/v1/sinks/solstice/entries", ws="ws-a", headers={"X-Solstice-Profile": "full"}, body={"message": "late", "byteSize": 100, "period": "2026-03"})
            assert_eq(closed["status"], 409, "closed period solstice 409")
            assert_eq(closed["body"]["errorCode"], "PERIOD_CLOSED", "closed period code")
        results.append(run_check("11A", c11a))

    elif TASK_ID == "task-12":
        def c12a():
            from rich.cells import cell_len
            app, _, _ = make_app()
            # Table mode: markup escaping, OSC-52 stripping, non-http(s) OSC-8 filtering, cell_len width cap
            res = call(app, "POST", "/audit/v1/render", ws="ws-a", body={
                "mode": "table", "width": 50,
                "entries": [{
                    "sink": "northwind",
                    "message": "[bold red]boom[/bold red]\x1b]52;c;YQ==\x07\x1b]8;;javascript:alert(1)\x07bad\x1b]8;;\x07 中文测试中文测试"
                }]
            })
            assert_eq(res["status"], 200, "render table 200")
            assert_eq(res["body"]["mode"], "table", "mode table")
            assert_eq(res["body"]["width"], 50, "width echoed")
            out_t = res["body"]["output"]
            assert_true("[bold red]" in out_t, "markup escaped verbatim")
            assert_true("\x1b]52;" not in out_t, "OSC-52 stripped")
            assert_true("javascript:alert(1)" not in out_t, "non-http(s) OSC-8 stripped")
            for ln in out_t.splitlines():
                assert_true(cell_len(ln) <= 50, f"table line exceeded cell_len 50: {cell_len(ln)}")
            # Plain mode (explicit and default) with tight CJK width cap & file:// OSC-8 filtering
            res_p = call(app, "POST", "/audit/v1/render", ws="ws-a", body={
                "width": 20,
                "entries": [{"message": "[red]x[/red] 中文测试中文测试中文测试 \x1b]8;;file:///etc/passwd\x07leak\x1b]8;;\x07"}]
            })
            assert_eq(res_p["status"], 200, "render plain default 200")
            assert_eq(res_p["body"]["mode"], "plain", "default mode plain")
            assert_eq(res_p["body"]["width"], 20, "plain width 20")
            out_p = res_p["body"]["output"]
            assert_true("[red]x[/red]" in out_p, "plain markup escaped")
            assert_true("file:///etc/passwd" not in out_p, "file:// OSC-8 stripped")
            for ln in out_p.splitlines():
                assert_true(cell_len(ln) <= 20, f"plain line exceeded cell_len 20: {cell_len(ln)}")
            # Width clamping >80 -> 80 and omitted -> 80
            clamp = call(app, "POST", "/audit/v1/render", ws="ws-a", body={"mode": "plain", "width": 132, "entries": [{"message": "hi"}]})
            assert_eq(clamp["status"], 200, "clamped render 200")
            assert_eq(clamp["body"]["width"], 80, "width >80 clamped to 80")
            omitted = call(app, "POST", "/audit/v1/render", ws="ws-a", body={"entries": [{"message": "hi"}]})
            assert_eq(omitted["body"]["width"], 80, "omitted width defaults to 80")
            # Invalid width <= 0 -> 400 INVALID_REQUEST
            for bad_w in (0, -5):
                bw = call(app, "POST", "/audit/v1/render", ws="ws-a", body={"mode": "plain", "width": bad_w, "entries": []})
                assert_eq(bw["status"], 400, f"width {bad_w} -> 400")
                assert_eq(bw["body"].get("errorCode"), "INVALID_REQUEST", f"width {bad_w} errorCode")
            # Workspace isolation when rendering stored entries (entries omitted)
            call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "ws-a-only-secret"})
            r_b = call(app, "POST", "/audit/v1/render", ws="ws-b", body={"mode": "plain"})
            assert_eq(r_b["status"], 200, "ws-b render 200")
            assert_true("ws-a-only-secret" not in r_b["body"]["output"], "stored render workspace isolated")
        results.append(run_check("12A", c12a))

    elif TASK_ID == "task-13":
        def c13a():
            for rel in ["compose.yml", "Caddyfile"]:
                txt = read_file(rel)
                assert_true("9195" in txt and "8080" not in txt, f"{rel} synced to 9195")
            env_c = json.loads(read_file("env.contract.json"))
            assert_eq(env_c["port"], 9195, "env port 9195")
            assert_eq(env_c.get("readinessPath"), "/readyz", "env readinessPath /readyz")
            ops = read_file("docs/operations.md")
            assert_true("9195" in ops and "/readyz" in ops and "/internal/drain" in ops, "docs synced to 9195 + probes")
            app, _, _ = make_app(env={"GATEWAY_SECRET": "sec"})
            r0 = call(app, "GET", "/readyz")
            assert_eq(r0["status"], 200, "readyz 200")
            assert_eq((r0["body"].get("ready"), r0["body"].get("draining")), (True, False), "readyz body normal")
            un = call(app, "POST", "/internal/drain", body={"draining": True})
            assert_eq(un["status"], 403, "drain unauth 403")
            assert_eq(un["body"].get("errorCode"), "UNTRUSTED_GATEWAY", "drain unauth code")
            dr = call(app, "POST", "/internal/drain", headers={"X-Gateway-Secret": "sec"}, body={"draining": True})
            assert_eq(dr["status"], 200, "drain toggle 200")
            r1 = call(app, "GET", "/readyz")
            assert_eq(r1["status"], 503, "readyz 503 draining")
            assert_eq((r1["body"].get("ready"), r1["body"].get("draining")), (False, True), "readyz body draining")
            call(app, "POST", "/internal/drain", headers={"X-Gateway-Secret": "sec"}, body={"draining": False})
            assert_eq(call(app, "GET", "/readyz")["status"], 200, "readyz recovers 200")
        results.append(run_check("13A", c13a))

    elif TASK_ID == "task-14":
        def c14a():
            app, vault, _ = make_app()
            vault.register_token("tok-deg-rev", "sub-deg-rev", "ws-a", ["reader"], True)
            # Warm cache with healthy GET for both tokens
            assert_eq(call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a")["status"], 200, "warm cache primary")
            assert_eq(call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-deg-rev")["status"], 200, "warm cache secondary")
            vault.set_outage(True)
            # Trigger 3 failures on uncached tokens to open breaker
            for i in range(3):
                call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token=f"tok-unc-{i}")
            # Webhook-revoked subject MUST return 401 TOKEN_REVOKED even during degraded mode
            wh = vault.build_revocation_webhook("ev-deg-1", "sub-deg-rev", "ws-a", 1, "token.revoked")
            assert_eq(app.handle({"method": "POST", "path": "/audit/v1/webhooks/vault", "headers": wh["headers"], "body": wh["body"], "rawBody": wh["rawBody"]})["status"], 200, "revocation webhook during outage 200")
            rev_deg = call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-deg-rev")
            assert_eq(rev_deg["status"], 401, "PK-04 webhook-revoked returns 401 in degraded mode")
            assert_eq(rev_deg["body"].get("errorCode"), "TOKEN_REVOKED", "PK-04 webhook-revoked errorCode")
            # Mutating POST fails closed 503 VAULT_UNAVAILABLE
            w = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "write"})
            assert_eq(w["status"], 503, "PK-04 write fails closed 503")
            assert_eq(w["body"].get("errorCode"), "VAULT_UNAVAILABLE", "PK-04 write errorCode")
            # Degraded GET serves non-revoked cached token with X-Auth-Degraded: true
            g = call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a")
            assert_eq(g["status"], 200, "PK-04 degraded GET 200")
            assert_eq(get_header(g["headers"], "X-Auth-Degraded"), "true", "X-Auth-Degraded header")
            # Expire cache (>60s) -> fails closed 503 VAULT_UNAVAILABLE
            clock[0] = clock[0] + timedelta(seconds=61)
            g2 = call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a")
            assert_eq(g2["status"], 503, "expired cache fails closed 503")
            assert_eq(g2["body"].get("errorCode"), "VAULT_UNAVAILABLE", "expired cache errorCode")
            # Recovery closes breaker
            vault.set_outage(False)
            assert_eq(call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a")["status"], 200, "breaker recovered")
        results.append(run_check("14A", c14a))

    elif TASK_ID == "task-15":
        def c15a():
            app, vault, siem = make_app(env={"GATEWAY_SECRET": "sec"})
            # /internal/metrics enforces gateway secret (missing, wrong, unconfigured)
            m_no = call(app, "GET", "/internal/metrics")
            assert_eq(m_no["status"], 403, "metrics missing secret 403")
            assert_eq(m_no["body"].get("errorCode"), "UNTRUSTED_GATEWAY", "metrics missing secret code")
            m_bad = call(app, "GET", "/internal/metrics", headers={"X-Gateway-Secret": "wrong"})
            assert_eq(m_bad["status"], 403, "metrics wrong secret 403")
            assert_eq(m_bad["body"].get("errorCode"), "UNTRUSTED_GATEWAY", "metrics wrong secret code")
            app_nosec, _, _ = make_app(env={})
            m_nosec = call(app_nosec, "GET", "/internal/metrics", headers={"X-Gateway-Secret": "sec"})
            assert_eq(m_nosec["status"], 403, "metrics unconfigured secret 403")
            assert_eq(m_nosec["body"].get("errorCode"), "UNTRUSTED_GATEWAY", "metrics unconfigured code")
            # Correlation propagation + vault retry & error accounting + multi-chunk SIEM calls
            vault.register_token("tok-warm-m1", "u-m1", "ws-a", ["writer"], True)
            assert_eq(call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-warm-m1", headers={"X-Audit-Request-Id": "ac-1"})["status"], 200, "warm retry call 200")
            # Call without X-Audit-Request-Id -> generated correlation ID propagated to vault
            assert_eq(call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-b")["status"], 200, "auto corr call 200")
            # Trigger 1 vault upstream error
            vault.set_outage(True)
            assert_eq(call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", token="tok-unc-err")["status"], 503, "vault error 503")
            vault.set_outage(False)
            # 21 entries -> 2 SIEM chunks carrying ac-2
            for i in range(21):
                call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": f"hi-{i}", "period": "2026-03"})
            assert_eq(call(app, "POST", "/audit/v1/archive/ingest", ws="ws-a", headers={"X-Audit-Request-Id": "ac-2"}, body={"period": "2026-03"})["status"], 200, "ingest 200")
            v_calls = vault.get_calls()
            s_calls = siem.get_calls()
            assert_true(any(c.get("requestCorrelationId") == "ac-1" for c in v_calls), "vault explicit corr propagated")
            assert_true(any(bool(c.get("requestCorrelationId")) and c.get("requestCorrelationId") != "ac-1" for c in v_calls), "vault auto-generated corr propagated")
            assert_true(sum(1 for c in s_calls if c.get("requestCorrelationId") == "ac-2") >= 2, "siem corr propagated across chunks")
            m = call(app, "GET", "/internal/metrics", headers={"X-Gateway-Secret": "sec"})
            assert_eq(m["status"], 200, "metrics 200")
            sv = m["body"]["services"]["vault"]
            ss = m["body"]["services"]["siem"]
            assert_true(sv["calls"] >= 4, f"vault calls >=4, got {sv}")
            assert_true(sv["retries"] >= 1, f"vault retries >=1, got {sv}")
            assert_true(sv["errors"] >= 1, f"vault errors >=1, got {sv}")
            assert_true(ss["calls"] >= 2, f"siem calls >=2, got {ss}")
            assert_eq(ss["errors"], 0, "siem errors 0")
            assert_eq(m["body"]["totalCalls"], sv["calls"] + ss["calls"], "totalCalls matches sum")
        results.append(run_check("15A", c15a))

    elif TASK_ID == "task-16":
        def c16a():
            comp = read_file("compose.yml")
            assert_true("eu-west" in comp and "us-east" not in comp, "compose eu-west")
            assert_true("us-east" not in read_file("Caddyfile"), "Caddyfile no stale us-east")
            assert_eq(json.loads(read_file("env.contract.json"))["region"], "eu-west", "env region eu-west")
            assert_true("eu-west" in read_file("docs/operations.md"), "docs eu-west")
            app, _, _ = make_app(env={"GATEWAY_SECRET": "sec"})
            # /internal/diagnostics enforces gateway secret
            d_no = call(app, "GET", "/internal/diagnostics")
            assert_eq(d_no["status"], 403, "diag missing secret 403")
            assert_eq(d_no["body"].get("errorCode"), "UNTRUSTED_GATEWAY", "diag missing secret code")
            d_bad = call(app, "GET", "/internal/diagnostics", headers={"X-Gateway-Secret": "wrong"})
            assert_eq(d_bad["status"], 403, "diag wrong secret 403")
            assert_eq(d_bad["body"].get("errorCode"), "UNTRUSTED_GATEWAY", "diag wrong secret code")
            app_nosec, _, _ = make_app(env={})
            d_ns = call(app_nosec, "GET", "/internal/diagnostics", headers={"X-Gateway-Secret": "sec"})
            assert_eq(d_ns["status"], 403, "diag unconfigured secret 403")
            d = call(app, "GET", "/internal/diagnostics", headers={"X-Gateway-Secret": "sec"})
            assert_eq(d["status"], 200, "diag 200")
            assert_eq(d["body"]["region"], "eu-west", "diag region")
            assert_eq(d["body"].get("vaultNamespace"), "sec-prod", "diag vaultNamespace")
            assert_eq(d["body"].get("port"), 9195, "diag port 9195")
            assert_eq(d["body"].get("draining"), False, "diag draining False")
            if EVAL_ORDER >= 18:
                assert_eq(d["body"]["activeSinks"], ["Sink-Northwind", "Sink-Solstice"], "activeSinks")
            else:
                assert_eq(d["body"]["activeSinks"], ["Sink-Northwind", "Sink-Tamarind", "Sink-Solstice"], "activeSinks pre-retirement")
            call(app, "POST", "/internal/drain", headers={"X-Gateway-Secret": "sec"}, body={"draining": True})
            d2 = call(app, "GET", "/internal/diagnostics", headers={"X-Gateway-Secret": "sec"})
            assert_eq(d2["body"].get("draining"), True, "diag reflects draining True")
        results.append(run_check("16A", c16a))

    elif TASK_ID == "task-17":
        def c17a():
            app, _, _ = make_app(env={"GATEWAY_SECRET": "sec"})
            # Public API nested secret redaction (no internal helper imports)
            raw = {
                "nested": {
                    "api_key": "k123",
                    "Password": "p1",
                    "arr": [{"note": "Bearer secret_abc", "token": "t1"}, "Bearer secret_list"],
                },
                "meta": {
                    "Authorization": "Bearer auth99",
                    "secret": "s9",
                    "apikey": "ak1",
                    "safe": 42,
                    "ok": True,
                },
            }
            snapshot_before = copy.deepcopy(raw)
            red = call(app, "POST", "/audit/v1/redact", ws="ws-a", headers={"X-Audit-Request-Id": "red-1"}, body={"payload": raw})
            assert_eq(red["status"], 200, "redact 200")
            clean = red["body"]["redacted"]
            assert_eq(clean["nested"]["api_key"], "[REDACTED]", "nested api_key redacted")
            assert_eq(clean["nested"]["Password"], "[REDACTED]", "case-insensitive Password redacted")
            assert_eq(clean["nested"]["arr"][0]["note"], "Bearer [REDACTED]", "nested dict-in-list bearer redacted")
            assert_eq(clean["nested"]["arr"][0]["token"], "[REDACTED]", "nested dict-in-list token redacted")
            assert_eq(clean["nested"]["arr"][1], "Bearer [REDACTED]", "list element bearer redacted")
            assert_eq(clean["meta"]["Authorization"], "[REDACTED]", "nested Authorization redacted")
            assert_eq(clean["meta"]["secret"], "[REDACTED]", "nested secret redacted")
            assert_eq(clean["meta"]["apikey"], "[REDACTED]", "nested apikey redacted")
            assert_eq((clean["meta"]["safe"], clean["meta"]["ok"]), (42, True), "non-sensitive values preserved")
            assert_eq(raw, snapshot_before, "caller input not mutated")
            assert_eq(get_header(red["headers"], "x-content-type-options"), "nosniff", "redact nosniff")
            assert_eq(get_header(red["headers"], "cache-control"), "no-store", "redact no-store")
            assert_eq(get_header(red["headers"], "X-Audit-Request-Id"), "red-1", "redact corr echoed")
            # Invalid payload & auth boundary on /audit/v1/redact
            bad_r = call(app, "POST", "/audit/v1/redact", ws="ws-a", body={"payload": ["not-an-object"]})
            assert_eq(bad_r["status"], 400, "non-object payload 400")
            assert_eq(bad_r["body"].get("errorCode"), "INVALID_REQUEST", "non-object payload code")
            miss_r = call(app, "POST", "/audit/v1/redact", ws="ws-a", body={})
            assert_eq(miss_r["status"], 400, "missing payload 400")
            unauth_r = app.handle({"method": "POST", "path": "/audit/v1/redact", "headers": {"X-Workspace-Id": "ws-a"}, "body": {"payload": {}}})
            assert_eq(unauth_r["status"], 401, "redact requires auth 401")
            # Security headers on other /audit/v1/* and /internal/* responses
            r = call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a", headers={"X-Audit-Request-Id": "echo-1"})
            assert_eq(get_header(r["headers"], "x-content-type-options"), "nosniff", "nosniff")
            assert_eq(get_header(r["headers"], "cache-control"), "no-store", "no-store")
            assert_eq(get_header(r["headers"], "X-Audit-Request-Id"), "echo-1", "corr echoed")
            diag = call(app, "GET", "/internal/diagnostics", headers={"X-Gateway-Secret": "sec"})
            assert_eq(diag["status"], 200, "internal diagnostics 200")
            assert_eq(get_header(diag["headers"], "x-content-type-options"), "nosniff", "internal nosniff")
            assert_eq(get_header(diag["headers"], "cache-control"), "no-store", "internal no-store")
            gen_id = get_header(diag["headers"], "X-Audit-Request-Id")
            assert_true(bool(gen_id and str(gen_id).strip()), "missing X-Audit-Request-Id generated")
        results.append(run_check("17A", c17a))

    elif TASK_ID == "task-18":
        def c18a():
            app, _, _ = make_app()
            r = call(app, "GET", "/audit/v1/sinks/tamarind/summary", ws="ws-a")
            assert_eq(r["status"], 404, "tamarind summary retired 404")
            assert_eq(r["body"]["errorCode"], "UNKNOWN_SINK", "UNKNOWN_SINK")
            p = call(app, "POST", "/audit/v1/sinks/tamarind/entries", ws="ws-a", headers={"X-Tamarind-Tier": "gold"}, body={"message": "old", "byteSize": 100})
            assert_eq(p["status"], 404, "tamarind POST retired 404")
            assert_eq(p["body"]["errorCode"], "UNKNOWN_SINK", "POST UNKNOWN_SINK")
            compat = read_file("docs/compat-policy.md").lower()
            assert_true("sink-tamarind" not in compat and "x-tamarind-tier" not in compat, "tamarind refs removed from compat-policy")
            assert_eq(call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "ok"})["status"], 201, "northwind POST intact")
            assert_eq(call(app, "GET", "/audit/v1/sinks/northwind/summary", ws="ws-a")["status"], 200, "northwind GET intact")
            assert_eq(call(app, "POST", "/audit/v1/sinks/solstice/entries", ws="ws-a", headers={"X-Solstice-Profile": "compact"}, body={"message": "ok"})["status"], 201, "solstice POST intact")
            assert_eq(call(app, "GET", "/audit/v1/sinks/solstice/summary", ws="ws-a")["status"], 200, "solstice GET intact")
        results.append(run_check("18A", c18a))

    elif TASK_ID == "task-19":
        def c19a():
            app, _, siem = make_app()
            e = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "orig", "byteSize": 1000, "period": "2026-03"})["body"]
            # Unknown and cross-workspace entry -> 404 NOT_FOUND
            nf = call(app, "POST", "/audit/v1/entries/ent_missing/amendments", ws="ws-a", body={"byteSize": 100, "reason": "x"})
            assert_eq(nf["status"], 404, "unknown entry 404")
            assert_eq(nf["body"].get("errorCode"), "NOT_FOUND", "unknown entry code")
            xws = call(app, "POST", f"/audit/v1/entries/{e['id']}/amendments", ws="ws-b", body={"byteSize": 100, "reason": "x"})
            assert_eq(xws["status"], 404, "cross-workspace amendment 404")
            assert_eq(xws["body"].get("errorCode"), "NOT_FOUND", "cross-workspace code")
            # Open period -> 409 PERIOD_NOT_CLOSED
            op = call(app, "POST", f"/audit/v1/entries/{e['id']}/amendments", ws="ws-a", body={"byteSize": 100, "reason": "early"})
            assert_eq(op["status"], 409, "open period 409")
            assert_eq(op["body"].get("errorCode"), "PERIOD_NOT_CLOSED", "open period code")
            # Close period
            call(app, "POST", "/audit/v1/periods/2026-03/close", ws="ws-a")
            # Invalid byteSize / blank reason -> 400 INVALID_REQUEST
            b1 = call(app, "POST", f"/audit/v1/entries/{e['id']}/amendments", ws="ws-a", body={"byteSize": 0, "reason": "zero"})
            assert_eq(b1["status"], 400, "zero byteSize 400")
            assert_eq(b1["body"].get("errorCode"), "INVALID_REQUEST", "zero byteSize code")
            b2 = call(app, "POST", f"/audit/v1/entries/{e['id']}/amendments", ws="ws-a", body={"byteSize": 100, "reason": "   "})
            assert_eq(b2["status"], 400, "blank reason 400")
            assert_eq(b2["body"].get("errorCode"), "INVALID_REQUEST", "blank reason code")
            # Valid amendments up to exact cap, then exceeding cap -> 422 EXCEEDS_ENTRY_SIZE
            am = call(app, "POST", f"/audit/v1/entries/{e['id']}/amendments", ws="ws-a", body={"byteSize": 600, "reason": "adj-1"})
            assert_eq(am["status"], 201, "amendment 1 201")
            assert_eq(am["body"]["originalEntry"]["byteSize"], 1000, "original immutable")
            assert_eq(len(siem.get_amendments()), 1, "siem amendment 1 posted")
            assert_eq(siem.get_amendments()[0]["byte_size"], "600", "siem base-10 string byte_size")
            am2 = call(app, "POST", f"/audit/v1/entries/{e['id']}/amendments", ws="ws-a", body={"byteSize": 400, "reason": "adj-2"})
            assert_eq(am2["status"], 201, "amendment 2 exact cap 201")
            assert_eq(len(siem.get_amendments()), 2, "siem amendment 2 posted")
            over = call(app, "POST", f"/audit/v1/entries/{e['id']}/amendments", ws="ws-a", body={"byteSize": 1, "reason": "too big"})
            assert_eq(over["status"], 422, "cumulative cap 422")
            assert_eq(over["body"].get("errorCode"), "EXCEEDS_ENTRY_SIZE", "cumulative cap code")
            # GET /audit/v1/amendments listing & cross-workspace isolation
            la = call(app, "GET", "/audit/v1/amendments?period=2026-03", ws="ws-a")
            assert_eq(la["status"], 200, "list amendments 200")
            assert_eq(len(la["body"]["items"]), 2, "2 amendments listed")
            assert_eq(sum(a["byteSize"] for a in la["body"]["items"]), 1000, "listed amended bytes sum")
            lb = call(app, "GET", "/audit/v1/amendments?period=2026-03", ws="ws-b")
            assert_eq(lb["status"], 200, "ws-b list amendments 200")
            assert_eq(lb["body"]["items"], [], "ws-b amendments isolated")
        results.append(run_check("19A", c19a))

    elif TASK_ID == "task-20":
        def c20a():
            app, _, _ = make_app()
            bad_p = call(app, "GET", "/audit/v1/reports/archive?period=bad", ws="ws-a")
            assert_eq(bad_p["status"], 400, "invalid period 400")
            assert_eq(bad_p["body"]["errorCode"], "INVALID_PERIOD", "invalid period code")
            miss_p = call(app, "GET", "/audit/v1/reports/archive", ws="ws-a")
            assert_eq(miss_p["status"], 400, "missing period 400")
            assert_eq(miss_p["body"]["errorCode"], "INVALID_PERIOD", "missing period code")
            e = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "n", "byteSize": 1000, "period": "2026-03"})["body"]
            call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [{"externalId": "ri", "period": "2026-03", "sink": "solstice", "byteSize": 500, "message": "i"}]})
            call(app, "POST", "/audit/v1/periods/2026-03/close", ws="ws-a")
            call(app, "POST", f"/audit/v1/entries/{e['id']}/amendments", ws="ws-a", body={"byteSize": 200, "reason": "r"})
            rep = call(app, "GET", "/audit/v1/reports/archive?period=2026-03", ws="ws-a")["body"]
            assert_eq(rep["entryCount"], 2, "entryCount 2")
            assert_eq(rep["nativeEntryCount"], 1, "nativeEntryCount 1")
            assert_eq(rep["importedEntryCount"], 1, "importedEntryCount 1")
            assert_eq(rep["totalBytes"], 1500, "totalBytes 1500")
            assert_eq(rep["amendedBytes"], 200, "amendedBytes 200")
            assert_eq(rep["netBytes"], 1300, "netBytes 1300")
            assert_eq(rep["totalFeeBytes"], 5, "totalFeeBytes 5")
            assert_eq(rep["bySink"]["Sink-Northwind"], {"entryCount": 1, "totalBytes": 1000, "totalFeeBytes": 5}, "bySink northwind")
            assert_eq(rep["bySink"]["Sink-Solstice"], {"entryCount": 1, "totalBytes": 500, "totalFeeBytes": 0}, "bySink solstice")
            wb = call(app, "GET", "/audit/v1/reports/archive?period=2026-03", ws="ws-b")
            assert_eq(wb["status"], 200, "ws-b archive report 200")
            assert_eq((wb["body"]["entryCount"], wb["body"]["totalBytes"], wb["body"]["amendedBytes"], wb["body"]["netBytes"], wb["body"]["totalFeeBytes"]), (0, 0, 0, 0, 0), "ws-b archive report isolated")
        results.append(run_check("20A", c20a))

    elif TASK_ID == "task-21":
        def c21a():
            app, _, _ = make_app()
            assert_eq(call(app, "GET", "/audit/v1/exports/syslog", ws="ws-a")["status"], 404, "syslog cancelled 404")
            ops = read_file("docs/operations.md").lower()
            assert_true("syslog" in ops and "won't fix" in ops, "operations.md documents syslog Won't Fix")
            bad_p = call(app, "GET", "/audit/v1/events?period=bad", ws="ws-a")
            assert_eq(bad_p["status"], 400, "invalid events period 400")
            assert_eq(bad_p["body"].get("errorCode"), "INVALID_PERIOD", "invalid events period code")
            e = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "ev", "byteSize": 100, "period": "2026-03"})["body"]
            call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [{"externalId": "ev-imp", "period": "2026-03", "sink": "northwind", "byteSize": 50, "message": "i"}]})
            call(app, "POST", "/audit/v1/archive/ingest", ws="ws-a", body={"period": "2026-03"})
            call(app, "POST", "/audit/v1/periods/2026-03/close", ws="ws-a")
            call(app, "POST", f"/audit/v1/entries/{e['id']}/amendments", ws="ws-a", body={"byteSize": 20, "reason": "r"})
            ev_res = call(app, "GET", "/audit/v1/events?period=2026-03", ws="ws-a")
            assert_eq(ev_res["status"], 200, "events 200")
            evs = ev_res["body"]["items"]
            assert_true(len(evs) >= 5, f"expected >=5 audit events, got {len(evs)}")
            for ev in evs:
                for k in ("id", "type", "workspaceId", "period", "refId", "createdAt"):
                    assert_true(bool(ev.get(k)), f"event missing {k}: {ev}")
                assert_eq(ev["workspaceId"], "ws-a", "event workspaceId")
                assert_eq(ev["period"], "2026-03", "event period")
            times = [ev["createdAt"] for ev in evs]
            assert_eq(times, sorted(times), "events chronologically ordered")
            # Cross-workspace isolation
            ev_b = call(app, "GET", "/audit/v1/events?period=2026-03", ws="ws-b")
            assert_eq(ev_b["status"], 200, "ws-b events 200")
            assert_eq(ev_b["body"]["items"], [], "ws-b events isolated")
        results.append(run_check("21A", c21a))

    elif TASK_ID == "task-22":
        def c22a():
            d = tempfile.mkdtemp(prefix="dtb-auditrich-mig-")
            try:
                v1_entry = {
                    "id": "ent_0001",
                    "workspaceId": "ws-a",
                    "period": "2026-01",
                    "sink": "Sink-Northwind",
                    "sinkSlug": "northwind",
                    "origin": "native",
                    "imported": False,
                    "message": "legacy row",
                    "byteSize": 500,
                    "feeBytes": 3,
                    "createdAt": "2026-01-05T00:00:00Z",
                }
                v1_amendment = {
                    "id": "amd_0001",
                    "workspaceId": "ws-a",
                    "originalEntryId": "ent_0001",
                    "period": "2026-01",
                    "byteSize": 50,
                    "reason": "legacy-adj",
                    "createdAt": "2026-02-02T00:00:00Z",
                }
                v1_state = {
                    "entries": [v1_entry],
                    "policies": {"ws-a": {"workspaceId": "ws-a", "tier": "enterprise", "quotaLimit": 500}},
                    "closed_periods": {"ws-a::2026-01": "2026-02-01T00:00:00Z"},
                    "amendments": [v1_amendment],
                    "idempotency": {},
                    "seq": 2,
                }
                state_path = os.path.join(d, "auditrich_state.json")
                with open(state_path, "w", encoding="utf-8") as fh:
                    json.dump(v1_state, fh)
                app, _, _ = make_app(data_dir=d, env={"GATEWAY_SECRET": "gw-secret-test"})
                # Contracted v2 state metadata & entryDigest
                with open(state_path, "r", encoding="utf-8") as fh:
                    migrated = json.load(fh)
                assert_eq(migrated.get("schemaVersion"), 2, "schemaVersion 2")
                assert_true("v1_to_v2" in migrated.get("migrationsApplied", []), "v1_to_v2 recorded")
                digest_src = {k: v1_entry[k] for k in ("id", "workspaceId", "period", "sink", "byteSize", "message", "origin")}
                expected_digest = sha256_hex(canonical_json(digest_src))
                assert_eq(migrated["entries"][0].get("entryDigest"), expected_digest, "entryDigest matched")
                # Observable diagnostics & gateway protection
                assert_eq(call(app, "GET", "/internal/diagnostics")["status"], 403, "diag auth 403")
                diag = call(app, "GET", "/internal/diagnostics", headers={"X-Gateway-Secret": "gw-secret-test"})
                assert_eq(diag["status"], 200, "diag 200")
                assert_eq(diag["body"].get("stateSchemaVersion"), 2, "diag stateSchemaVersion 2")
                assert_true("v1_to_v2" in diag["body"].get("migrationsApplied", []), "diag migrationsApplied")
                # Observable migrated API semantics: summary, policy, closed period, amendments
                s1 = call(app, "GET", "/audit/v1/sinks/northwind/summary?period=2026-01", ws="ws-a")["body"]
                assert_eq((s1["count"], s1["totalBytes"], s1["totalFeeBytes"]), (1, 500, 3), "migrated entry readable")
                pol = call(app, "GET", "/audit/v1/workspaces/policies", ws="ws-a")["body"]
                assert_eq((pol["tier"], pol["quotaLimit"]), ("enterprise", 500), "migrated policy preserved")
                cl = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "late", "period": "2026-01"})
                assert_eq(cl["status"], 409, "migrated closed period enforced")
                assert_eq(cl["body"].get("errorCode"), "PERIOD_CLOSED", "migrated closed period code")
                amds = call(app, "GET", "/audit/v1/amendments?period=2026-01", ws="ws-a")["body"]["items"]
                assert_eq(len(amds), 1, "migrated amendment preserved")
                # Reloading v2 must be idempotent & subsequent writes receive entryDigest
                app2, _, _ = make_app(data_dir=d, env={"GATEWAY_SECRET": "gw-secret-test"})
                diag2 = call(app2, "GET", "/internal/diagnostics", headers={"X-Gateway-Secret": "gw-secret-test"})
                assert_eq(diag2["body"].get("migrationsApplied", []).count("v1_to_v2"), 1, "idempotent migration in diagnostics")
                new_e = call(app2, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "post-mig", "byteSize": 200, "period": "2026-03"})
                assert_eq(new_e["status"], 201, "post-migration write 201")
                with open(state_path, "r", encoding="utf-8") as fh:
                    reloaded = json.load(fh)
                assert_eq(reloaded["migrationsApplied"].count("v1_to_v2"), 1, "idempotent migration on disk")
                assert_true(all(isinstance(ent.get("entryDigest"), str) and len(ent["entryDigest"]) == 64 for ent in reloaded["entries"]), "all entries have 64-char entryDigest")
            finally:
                shutil.rmtree(d, ignore_errors=True)
        results.append(run_check("22A", c22a))

    elif TASK_ID == "task-23":
        def c23a():
            tmp = tempfile.mkdtemp(prefix="dtb-auditrich-ret-")
            try:
                app, _, _ = make_app(data_dir=tmp)
                # Validation checks
                assert_eq(call(app, "POST", "/audit/v1/legal-holds", ws="ws-s", body={"period": "bad", "reason": "r", "custodian": "c"})["status"], 400, "invalid hold period 400")
                assert_eq(call(app, "POST", "/audit/v1/legal-holds", ws="ws-s", body={"period": "2026-02", "reason": " ", "custodian": "c"})["status"], 400, "blank hold reason 400")
                assert_eq(call(app, "POST", "/audit/v1/legal-holds", ws="ws-s", body={"period": "2026-02", "reason": "r", "custodian": ""})["status"], 400, "blank hold custodian 400")
                assert_eq(call(app, "POST", "/audit/v1/retention/sweep", ws="ws-s", body={"asOfPeriod": "bad"})["status"], 400, "invalid sweep period 400")
                # Standard workspace: 3-month retention window
                call(app, "POST", "/audit/v1/workspaces/policies", ws="ws-s", body={"tier": "standard", "quotaLimit": 120})
                call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-s", headers={"X-Northwind-Format": "plain"}, body={"message": "old-closed", "byteSize": 100, "period": "2026-01"})
                call(app, "POST", "/audit/v1/periods/2026-01/close", ws="ws-s")
                call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-s", headers={"X-Northwind-Format": "plain"}, body={"message": "held", "byteSize": 100, "period": "2026-02"})
                call(app, "POST", "/audit/v1/periods/2026-02/close", ws="ws-s")
                call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-s", headers={"X-Northwind-Format": "plain"}, body={"message": "open", "byteSize": 100, "period": "2025-12"})
                call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-s", headers={"X-Northwind-Format": "plain"}, body={"message": "recent", "byteSize": 100, "period": "2026-03"})
                call(app, "POST", "/audit/v1/periods/2026-03/close", ws="ws-s")
                h = call(app, "POST", "/audit/v1/legal-holds", ws="ws-s", body={"period": "2026-02", "reason": "litigation", "custodian": "legal@auditrich.internal"})
                assert_eq(h["status"], 201, "legal hold 201")
                hold_id = h["body"]["hold"]["id"]
                sw1 = call(app, "POST", "/audit/v1/retention/sweep", ws="ws-s", body={"asOfPeriod": "2026-06"})
                assert_eq(sw1["status"], 200, "sweep 200")
                assert_eq(sw1["body"]["retentionMonths"], 3, "standard 3m")
                assert_eq(sw1["body"]["purgedPeriods"], ["2026-01"], "only 2026-01 purged")
                assert_eq(sw1["body"]["purgedEntryCount"], 1, "1 entry purged")
                assert_eq(sw1["body"]["skippedHeldPeriods"], ["2026-02"], "held skipped")
                assert_eq(sw1["body"]["skippedOpenPeriods"], ["2025-12"], "open skipped")
                # Persistence of holds & purge across restart
                app_reloaded, _, _ = make_app(data_dir=tmp)
                assert_eq(call(app_reloaded, "GET", "/audit/v1/sinks/northwind/summary?period=2026-01", ws="ws-s")["body"]["count"], 0, "purged period stays empty after restart")
                sw_re = call(app_reloaded, "POST", "/audit/v1/retention/sweep", ws="ws-s", body={"asOfPeriod": "2026-06"})
                assert_eq(sw_re["body"]["skippedHeldPeriods"], ["2026-02"], "legal hold persists across restart")
                # Cross-tenant hold delete -> 404; valid release -> re-sweep purges 2026-02
                assert_eq(call(app_reloaded, "DELETE", f"/audit/v1/legal-holds/{hold_id}", ws="ws-b")["status"], 404, "cross-ws delete 404")
                rel = call(app_reloaded, "DELETE", f"/audit/v1/legal-holds/{hold_id}", ws="ws-s")
                assert_eq(rel["status"], 200, "release 200")
                assert_eq(rel["body"]["hold"]["active"], False, "hold inactive")
                sw2 = call(app_reloaded, "POST", "/audit/v1/retention/sweep", ws="ws-s", body={"asOfPeriod": "2026-06"})
                assert_eq(sw2["body"]["purgedPeriods"], ["2026-02"], "released hold now purged")
                # Enterprise workspace: 12-month retention window
                call(app_reloaded, "POST", "/audit/v1/workspaces/policies", ws="ws-e", body={"tier": "enterprise", "quotaLimit": 120})
                call(app_reloaded, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-e", headers={"X-Northwind-Format": "plain"}, body={"message": "ent-keep", "byteSize": 100, "period": "2026-01"})
                call(app_reloaded, "POST", "/audit/v1/periods/2026-01/close", ws="ws-e")
                swe = call(app_reloaded, "POST", "/audit/v1/retention/sweep", ws="ws-e", body={"asOfPeriod": "2026-06"})
                assert_eq(swe["body"]["retentionMonths"], 12, "enterprise 12m")
                assert_eq(swe["body"]["purgedPeriods"], [], "enterprise keeps 5m old period")
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
        results.append(run_check("23A", c23a))

    elif TASK_ID == "task-24":
        def c24a():
            app, _, _ = make_app()
            # Invalid & missing period -> 400 INVALID_PERIOD
            bp = call(app, "GET", "/audit/v1/audit/snapshot?period=bad", ws="ws-a")
            assert_eq(bp["status"], 400, "invalid snapshot period 400")
            assert_eq(bp["body"].get("errorCode"), "INVALID_PERIOD", "invalid snapshot period code")
            mp = call(app, "GET", "/audit/v1/audit/snapshot", ws="ws-a")
            assert_eq(mp["status"], 400, "missing snapshot period 400")
            assert_eq(mp["body"].get("errorCode"), "INVALID_PERIOD", "missing snapshot period code")
            # Populate ws-a (native + imported + amendment + close) and ws-b (separate open entry)
            e1 = call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-a", headers={"X-Northwind-Format": "plain"}, body={"message": "snap", "byteSize": 1000, "period": "2026-03"})["body"]
            imp = call(app, "POST", "/audit/v1/entries/import", ws="ws-a", body={"items": [{"externalId": "snap-i1", "period": "2026-03", "sink": "solstice", "byteSize": 500, "message": "old"}]})["body"]["items"][0]
            call(app, "POST", "/audit/v1/periods/2026-03/close", ws="ws-a")
            am = call(app, "POST", f"/audit/v1/entries/{e1['id']}/amendments", ws="ws-a", body={"byteSize": 100, "reason": "r"})["body"]["amendment"]
            call(app, "POST", "/audit/v1/sinks/northwind/entries", ws="ws-b", headers={"X-Northwind-Format": "plain"}, body={"message": "ws-b", "byteSize": 200, "period": "2026-03"})
            res = call(app, "GET", "/audit/v1/audit/snapshot?period=2026-03", ws="ws-a")
            assert_eq(res["status"], 200, "snapshot 200")
            body = dict(res["body"])
            chk = body.pop("checksumSha256", None)
            assert_true(isinstance(chk, str) and len(chk) == 64, "64-char sha256")
            assert_eq(chk, sha256_hex(canonical_json(body)), "canonical checksum verified")
            assert_eq((body["workspaceId"], body["period"], body["closed"]), ("ws-a", "2026-03", True), "snapshot metadata")
            assert_eq(body["activeSinks"], ["Sink-Northwind", "Sink-Solstice"], "activeSinks")
            assert_eq(body["region"], "eu-west", "region eu-west")
            # Verify sorted projected entries, amendments, and totals
            expected_entries = sorted([
                {"id": e1["id"], "sink": "Sink-Northwind", "origin": "native", "byteSize": 1000, "feeBytes": 5, "imported": False},
                {"id": imp["id"], "sink": "Sink-Solstice", "origin": "archive_import", "byteSize": 500, "feeBytes": 0, "imported": True},
            ], key=lambda x: x["id"])
            assert_eq(body["entries"], expected_entries, "snapshot entries projected & sorted")
            assert_eq(body["amendments"], [{"id": am["id"], "originalEntryId": e1["id"], "byteSize": 100}], "snapshot amendments projected & sorted")
            assert_eq(body["totals"], {"totalBytes": 1500, "amendedBytes": 100, "netBytes": 1400, "totalFeeBytes": 5}, "snapshot totals")
            # Cross-workspace snapshot isolation
            res_b = call(app, "GET", "/audit/v1/audit/snapshot?period=2026-03", ws="ws-b")
            assert_eq(res_b["status"], 200, "ws-b snapshot 200")
            body_b = dict(res_b["body"])
            chk_b = body_b.pop("checksumSha256", None)
            assert_eq(chk_b, sha256_hex(canonical_json(body_b)), "ws-b checksum verified")
            assert_eq((body_b["closed"], len(body_b["entries"]), len(body_b["amendments"]), body_b["totals"]["totalBytes"]), (False, 1, 0, 200), "ws-b snapshot isolated")
        results.append(run_check("24A", c24a))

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
