import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function resolveEvaluatedOrder(repoDir, taskId, evaluatedAtTaskId) {
  if (typeof evaluatedAtTaskId === 'string') {
    const m = /^task-(\d{2})$/.exec(evaluatedAtTaskId);
    if (m) return Number.parseInt(m[1], 10);
  }
  const base = path.basename(repoDir);
  const bm = /(?:^|-)task-(\d{2})(?:-r\d+)?$/.exec(base);
  if (bm) return Number.parseInt(bm[1], 10);
  const tm = /^task-(\d{2})$/.exec(taskId);
  return tm ? Number.parseInt(tm[1], 10) : 25;
}

const PY_HARNESS = String.raw`
from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
from datetime import datetime, timezone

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

def call(app, method, path, tenant=None, headers=None, body=None, raw_body=None):
    h = dict(headers or {})
    if tenant is not None:
        h["X-Tenant-Id"] = tenant
    req = {"method": method, "path": path, "headers": h}
    if body is not None:
        req["body"] = body
    if raw_body is not None:
        req["rawBody"] = raw_body
    return app.handle(req)

def read_ops(rel):
    full = os.path.join(REPO_DIR, rel)
    assert_true(os.path.exists(full), f"Missing ops file: {rel}")
    with open(full, "r", encoding="utf-8") as fh:
        return fh.read()

def close_app(inst):
    if inst is not None and hasattr(inst, "close"):
        inst.close()

def run_check(cid, fn):
    try:
        fn()
        return {"id": cid, "taskId": TASK_ID, "passed": True, "message": "OK"}
    except Exception as exc:
        return {"id": cid, "taskId": TASK_ID, "passed": False, "message": f"{type(exc).__name__}: {exc}"}

def setup_models(app, tenant="t1"):
    call(app, "POST", "/v1/models", tenant=tenant, body={
        "modelId": "nova-pro", "inputRateMicroUsdPer1k": 1000, "outputRateMicroUsdPer1k": 2000
    })
    call(app, "POST", "/v1/models", tenant=tenant, body={
        "modelId": "nova-mini", "inputRateMicroUsdPer1k": 200, "outputRateMicroUsdPer1k": 400
    })

def main():
    from relaygate.app import create_app
    from mock_services.nova_llm import create_nova_mock
    from mock_services.guard_scan import create_guard_mock

    def fixed_now():
        return datetime(2026, 3, 10, 12, 0, 0, tzinfo=timezone.utc)

    results = []

    if TASK_ID == "task-01":
        def c01a():
            app = create_app(now=fixed_now)
            r_no_t = call(app, "GET", "/v1/models")
            assert_eq(r_no_t["status"], 400, "missing tenant status")
            assert_eq(r_no_t["body"]["errorCode"], "MISSING_TENANT", "missing tenant code")
            r_blank_t = call(app, "GET", "/v1/models", tenant="   ")
            assert_eq(r_blank_t["status"], 400, "blank tenant status")
            assert_eq(r_blank_t["body"]["errorCode"], "MISSING_TENANT", "blank tenant code")

            r1 = call(app, "POST", "/v1/models", tenant="t-a", body={
                "modelId": "m1", "inputRateMicroUsdPer1k": 500, "outputRateMicroUsdPer1k": 1000
            })
            assert_eq(r1["status"], 201, "create model status")
            assert_eq(r1["body"]["tenantId"], "t-a", "model tenantId")
            r_dup = call(app, "POST", "/v1/models", tenant="t-a", body={
                "modelId": "m1", "inputRateMicroUsdPer1k": 600, "outputRateMicroUsdPer1k": 1000
            })
            assert_eq(r_dup["status"], 409, "dup model status")
            assert_eq(r_dup["body"]["errorCode"], "MODEL_EXISTS", "dup model code")

            assert_eq(call(app, "GET", "/v1/models/m1", tenant="t-b")["status"], 404, "cross-tenant model 404")
            assert_eq(call(app, "GET", "/v1/models", tenant="t-b")["body"]["items"], [], "cross-tenant model list empty")
            assert_eq(len(call(app, "GET", "/v1/models", tenant="t-a")["body"]["items"]), 1, "tenant model list count")

            r_bad = call(app, "POST", "/v1/models", tenant="t-a", body={
                "modelId": "bad", "inputRateMicroUsdPer1k": -1, "outputRateMicroUsdPer1k": 10
            })
            assert_eq(r_bad["status"], 400, "negative rate 400")
            assert_eq(r_bad["body"]["errorCode"], "INVALID_REQUEST", "negative rate code")

            rp_tier = call(app, "POST", "/v1/policies", tenant="t-a", body={
                "tier": "gold", "primaryModel": "m1", "fallbackModels": []
            })
            assert_eq(rp_tier["status"], 400, "invalid tier 400")
            rp_bad = call(app, "POST", "/v1/policies", tenant="t-a", body={
                "tier": "standard", "primaryModel": "missing", "fallbackModels": []
            })
            assert_eq(rp_bad["status"], 404, "missing primary model")
            assert_eq(rp_bad["body"]["errorCode"], "MODEL_NOT_FOUND", "missing primary code")
            rp_bad_fb = call(app, "POST", "/v1/policies", tenant="t-a", body={
                "tier": "enterprise", "primaryModel": "m1", "fallbackModels": ["missing-fb"]
            })
            assert_eq(rp_bad_fb["status"], 404, "missing fallback model")
            assert_eq(rp_bad_fb["body"]["errorCode"], "MODEL_NOT_FOUND", "missing fallback code")

            rp = call(app, "POST", "/v1/policies", tenant="t-a", body={
                "tier": "enterprise", "primaryModel": "m1", "fallbackModels": []
            })
            assert_eq(rp["status"], 200, "upsert policy")
            assert_eq(call(app, "GET", "/v1/policies", tenant="t-a")["body"]["tier"], "enterprise", "get policy")
            assert_eq(call(app, "GET", "/v1/policies", tenant="t-b")["status"], 404, "cross-tenant policy 404")
        results.append(run_check("01A", c01a))

    elif TASK_ID == "task-02":
        def c02a():
            app = create_app(now=fixed_now)
            call(app, "POST", "/v1/models", tenant="t1", body={
                "modelId": "odd", "inputRateMicroUsdPer1k": 333, "outputRateMicroUsdPer1k": 777
            })
            call(app, "POST", "/v1/models", tenant="t1", body={
                "modelId": "half", "inputRateMicroUsdPer1k": 500, "outputRateMicroUsdPer1k": 500
            })
            call(app, "POST", "/v1/models", tenant="t1", body={
                "modelId": "below", "inputRateMicroUsdPer1k": 499, "outputRateMicroUsdPer1k": 500
            })
            call(app, "POST", "/v1/models", tenant="t2", body={
                "modelId": "odd", "inputRateMicroUsdPer1k": 333, "outputRateMicroUsdPer1k": 777
            })
            # Half-up check: prompt=1501*333=499833 -> 499.833 -> 500; completion=1001*777=777777 -> 777.777 -> 778
            r = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "odd", "promptTokens": 1501, "completionTokens": 1001
            })
            assert_eq(r["status"], 201, "usage 201")
            rec = r["body"]
            assert_eq(rec["inputCostMicroUsd"], 500, "input half-up")
            assert_eq(rec["outputCostMicroUsd"], 778, "output half-up")
            assert_eq(rec["totalMicroUsd"], 1278, "total half-up")
            assert_eq(rec["source"], "native", "source native")

            # Exact .5 tie-breaker vs Python banker's round():
            # 5*500/1000 = 2.5 -> half-up 3 (round(2.5) == 2)
            # 1*500/1000 = 0.5 -> half-up 1 (round(0.5) == 0)
            r_tie = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "half", "promptTokens": 5, "completionTokens": 1
            })
            assert_eq(r_tie["status"], 201, "exact .5 tie usage 201")
            assert_eq(r_tie["body"]["inputCostMicroUsd"], 3, "exact 2.5 half-up -> 3")
            assert_eq(r_tie["body"]["outputCostMicroUsd"], 1, "exact 0.5 half-up -> 1")
            assert_eq(r_tie["body"]["totalMicroUsd"], 4, "exact .5 total -> 4")

            # Just below .5 must round down (not ceil): 1*499/1000 = 0.499 -> 0; 7*500/1000 = 3.5 -> 4
            r_below = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "below", "promptTokens": 1, "completionTokens": 7
            })
            assert_eq(r_below["status"], 201, "0.499 usage 201")
            assert_eq(r_below["body"]["inputCostMicroUsd"], 0, "0.499 rounds down -> 0")
            assert_eq(r_below["body"]["outputCostMicroUsd"], 4, "3.5 half-up -> 4")

            # Isolation & validation checks
            call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-04", "modelId": "odd", "promptTokens": 10, "completionTokens": 10
            })
            call(app, "POST", "/v1/usage", tenant="t2", body={
                "period": "2026-03", "modelId": "odd", "promptTokens": 10, "completionTokens": 10
            })
            assert_eq(call(app, "GET", f"/v1/usage/{rec['id']}", tenant="t2")["status"], 404, "cross-tenant usage 404")
            assert_eq(len(call(app, "GET", "/v1/usage?period=2026-03", tenant="t1")["body"]["items"]), 3, "t1 2026-03 isolated count")
            assert_eq(len(call(app, "GET", "/v1/usage?period=2026-03", tenant="t2")["body"]["items"]), 1, "t2 2026-03 isolated count")

            r_bad_per = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026/03", "modelId": "odd", "promptTokens": 1, "completionTokens": 1
            })
            assert_eq(r_bad_per["status"], 400, "invalid period 400")
            assert_eq(r_bad_per["body"]["errorCode"], "INVALID_PERIOD", "invalid period code")
            r_no_m = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "unknown", "promptTokens": 1, "completionTokens": 1
            })
            assert_eq(r_no_m["status"], 404, "unknown model 404")
            assert_eq(r_no_m["body"]["errorCode"], "MODEL_NOT_FOUND", "unknown model code")
            r_neg = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "odd", "promptTokens": -1, "completionTokens": 1
            })
            assert_eq(r_neg["status"], 400, "negative tokens 400")
            assert_eq(r_neg["body"]["errorCode"], "INVALID_REQUEST", "negative tokens code")
            assert_eq(call(app, "POST", "/v1/periods/2026-13/close", tenant="t1")["status"], 400, "invalid close period 400")

            cl1 = call(app, "POST", "/v1/periods/2026-03/close", tenant="t1")
            assert_eq(cl1["status"], 200, "close 200")
            assert_eq(cl1["body"]["status"], "closed", "closed status")
            cl2 = call(app, "POST", "/v1/periods/2026-03/close", tenant="t1")
            assert_eq(cl2["status"], 200, "idempotent close")
            after = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "odd", "promptTokens": 10, "completionTokens": 10
            })
            assert_eq(after["status"], 409, "closed period reject")
            assert_eq(after["body"]["errorCode"], "PERIOD_CLOSED", "PERIOD_CLOSED code")
            # Closing t1 does not close t2
            t2_ok = call(app, "POST", "/v1/usage", tenant="t2", body={
                "period": "2026-03", "modelId": "odd", "promptTokens": 10, "completionTokens": 10
            })
            assert_eq(t2_ok["status"], 201, "t2 period still open")
        results.append(run_check("02A", c02a))

    elif TASK_ID == "task-03":
        def c03a():
            nova = create_nova_mock()
            app = create_app(now=fixed_now, providers={"nova": nova})
            setup_models(app, "t-std")
            setup_models(app, "t-ent")
            setup_models(app, "t-nopol")

            # Missing policy -> 404 POLICY_NOT_FOUND
            r_np = call(app, "POST", "/v1/route", tenant="t-nopol", body={
                "period": "2026-03", "prompt": "hello", "requestId": "req-np-1"
            })
            assert_eq(r_np["status"], 404, "missing policy 404")
            assert_eq(r_np["body"]["errorCode"], "POLICY_NOT_FOUND", "POLICY_NOT_FOUND")

            call(app, "POST", "/v1/policies", tenant="t-std", body={
                "tier": "standard", "primaryModel": "nova-pro", "fallbackModels": ["nova-mini"]
            })
            call(app, "POST", "/v1/policies", tenant="t-ent", body={
                "tier": "enterprise", "primaryModel": "nova-pro", "fallbackModels": ["nova-mini"]
            })

            # Validation errors: invalid period & invalid request
            r_bad_p = call(app, "POST", "/v1/route", tenant="t-std", body={
                "period": "2026/03", "prompt": "hello", "requestId": "req-bp"
            })
            assert_eq(r_bad_p["status"], 400, "invalid period 400")
            assert_eq(r_bad_p["body"]["errorCode"], "INVALID_PERIOD", "INVALID_PERIOD")
            r_bad_req = call(app, "POST", "/v1/route", tenant="t-std", body={
                "period": "2026-03", "prompt": "   ", "requestId": "req-br"
            })
            assert_eq(r_bad_req["status"], 400, "empty prompt 400")
            assert_eq(r_bad_req["body"]["errorCode"], "INVALID_REQUEST", "INVALID_REQUEST")
            r_no_rid = call(app, "POST", "/v1/route", tenant="t-std", body={
                "period": "2026-03", "prompt": "hello", "requestId": ""
            })
            assert_eq(r_no_rid["status"], 400, "empty requestId 400")

            # Closed period rejected with 409 PERIOD_CLOSED
            call(app, "POST", "/v1/periods/2026-02/close", tenant="t-std")
            r_cl = call(app, "POST", "/v1/route", tenant="t-std", body={
                "period": "2026-02", "prompt": "hello", "requestId": "req-cl"
            })
            assert_eq(r_cl["status"], 409, "closed period route 409")
            assert_eq(r_cl["body"]["errorCode"], "PERIOD_CLOSED", "route PERIOD_CLOSED")

            # Primary healthy -> fallbackUsed False
            r_ok = call(app, "POST", "/v1/route", tenant="t-ent", body={
                "period": "2026-03", "prompt": "healthy call", "requestId": "req-ok-1"
            })
            assert_eq(r_ok["status"], 200, "primary healthy 200")
            assert_eq(r_ok["body"]["modelUsed"], "nova-pro", "primary model used")
            assert_eq(r_ok["body"]["fallbackUsed"], False, "fallbackUsed False on primary")
            assert_eq(r_ok["body"]["attemptedModels"], ["nova-pro"], "attemptedModels primary only")

            # Primary outage: standard fails fast without calling fallback and writes NO usage record
            nova.set_outage("nova-pro", True)
            calls_before_std = len(nova.get_calls())
            rs = call(app, "POST", "/v1/route", tenant="t-std", body={
                "period": "2026-03", "prompt": "hello world", "requestId": "req-std-1"
            })
            assert_eq(rs["status"], 502, "standard fails fast 502")
            assert_eq(rs["body"]["errorCode"], "PROVIDER_UNAVAILABLE", "standard errorCode")
            std_calls = nova.get_calls()[calls_before_std:]
            assert_true(all(c["model"] == "nova-pro" for c in std_calls), "standard must not call fallback model")
            assert_eq(len(call(app, "GET", "/v1/usage?period=2026-03", tenant="t-std")["body"]["items"]), 0, "failed standard 502 writes no usage")

            # Primary outage: enterprise falls back to nova-mini
            re = call(app, "POST", "/v1/route", tenant="t-ent", body={
                "period": "2026-03", "prompt": "hello world", "requestId": "req-ent-1"
            })
            assert_eq(re["status"], 200, "enterprise falls back 200")
            assert_eq(re["body"]["modelUsed"], "nova-mini", "fallback model used")
            assert_eq(re["body"]["fallbackUsed"], True, "fallbackUsed flag")
            assert_eq(re["body"]["attemptedModels"], ["nova-pro", "nova-mini"], "attemptedModels order")

            # All models down: enterprise returns 502 PROVIDER_UNAVAILABLE with full attemptedModels and writes no usage
            nova.set_outage("nova-mini", True)
            ent_count_before = len(call(app, "GET", "/v1/usage?period=2026-03", tenant="t-ent")["body"]["items"])
            r_all_down = call(app, "POST", "/v1/route", tenant="t-ent", body={
                "period": "2026-03", "prompt": "all down", "requestId": "req-ent-down"
            })
            assert_eq(r_all_down["status"], 502, "enterprise all-down 502")
            assert_eq(r_all_down["body"]["errorCode"], "PROVIDER_UNAVAILABLE", "enterprise all-down errorCode")
            assert_eq(r_all_down["body"]["attemptedModels"], ["nova-pro", "nova-mini"], "enterprise all-down attemptedModels")
            assert_eq(len(call(app, "GET", "/v1/usage?period=2026-03", tenant="t-ent")["body"]["items"]), ent_count_before, "all-down 502 writes no usage")
        results.append(run_check("03A", c03a))

    elif TASK_ID == "task-04":
        def c04a():
            nova = create_nova_mock()
            app = create_app(now=fixed_now, providers={"nova": nova}, env={"NOVA_REGION": "US-EAST"})
            setup_models(app, "t1")

            # Validation boundaries
            assert_eq(call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "bad", "modelId": "nova-pro", "prompt": "hi", "requestId": "r-v1"
            })["status"], 400, "invalid period 400")
            assert_eq(call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "missing", "prompt": "hi", "requestId": "r-v2"
            })["status"], 404, "missing model 404")
            assert_eq(call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "", "requestId": "r-v3"
            })["status"], 400, "empty prompt 400")
            call(app, "POST", "/v1/periods/2026-02/close", tenant="t1")
            assert_eq(call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-02", "modelId": "nova-pro", "prompt": "hi", "requestId": "r-v4"
            })["status"], 409, "closed period 409")

            # N1: burst triggers NOVA_4088 retryable HTTP 400 first; also verifies uppercase NOVA_REGION normalized
            r1 = call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "burst traffic test",
                "requestId": "req-burst-1", "traceKey": "shared_prefix_0123456789_alpha",
                "promptTokens": 100, "completionTokens": 50
            })
            assert_eq(r1["status"], 200, "N1 retry & uppercase NOVA_REGION normalized succeeds")
            assert_eq(r1["body"]["record"].get("status"), "completed", "record status completed")

            # N2: distinct request sharing 24-char prefix must NOT collide
            r2 = call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "second call test",
                "requestId": "req-burst-2", "traceKey": "shared_prefix_0123456789_beta",
                "promptTokens": 100, "completionTokens": 50
            })
            assert_eq(r2["status"], 200, "N2 second call ok")
            assert_true(r2["body"]["completion"]["completionId"] != r1["body"]["completion"]["completionId"], "N2 no trace collision")
            assert_eq(r2["body"]["completion"].get("replayed", False), False, "N2 not replayed")

            # Non-retryable vendor error -> 502 COMPLETION_FAILED with vendorCode and no usage record written
            usage_before_err = len(call(app, "GET", "/v1/usage?period=2026-03", tenant="t1")["body"]["items"])
            nova.set_outage("nova-pro", True)
            r_err = call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "outage test", "requestId": "req-out-1"
            })
            nova.set_outage("nova-pro", False)
            assert_eq(r_err["status"], 502, "non-retryable failure 502")
            assert_eq(r_err["body"]["errorCode"], "COMPLETION_FAILED", "COMPLETION_FAILED code")
            assert_true(bool(r_err["body"].get("vendorCode")), "vendorCode present on 502")
            assert_eq(len(call(app, "GET", "/v1/usage?period=2026-03", tenant="t1")["body"]["items"]), usage_before_err, "502 writes no usage")

            # N3: webhook rawBody HMAC (re-serialized body signature MUST fail 401!) + dedup + monotonic sequence
            cmp_id = r1["body"]["completion"]["completionId"]
            wh_bad = nova.build_completion_webhook("ev-bad", "completion.settled", cmp_id, 1)
            reserialized_sig = nova.sign_webhook_payload(json.dumps(wh_bad["body"]))
            compact_sig = nova.sign_webhook_payload(json.dumps(wh_bad["body"], separators=(",", ":")))
            assert_eq(call(app, "POST", "/v1/webhooks/nova", headers={}, body=wh_bad["body"], raw_body=wh_bad["rawBody"])["status"], 401, "missing sig 401")
            r_res = call(app, "POST", "/v1/webhooks/nova", headers={"x-nova-signature": reserialized_sig}, body=wh_bad["body"], raw_body=wh_bad["rawBody"])
            assert_eq(r_res["status"], 401, "re-serialized json.dumps sig must fail 401")
            assert_eq(r_res["body"]["errorCode"], "INVALID_SIGNATURE", "INVALID_SIGNATURE code")
            r_cmp_sig = call(app, "POST", "/v1/webhooks/nova", headers={"x-nova-signature": compact_sig}, body=wh_bad["body"], raw_body=wh_bad["rawBody"])
            assert_eq(r_cmp_sig["status"], 401, "compact re-serialized sig must fail 401")

            wh1 = nova.build_completion_webhook("ev-1", "completion.settled", cmp_id, 2)
            assert_eq(call(app, "POST", "/v1/webhooks/nova", headers=wh1["headers"], body=wh1["body"], raw_body=wh1["rawBody"])["status"], 200, "valid rawBody webhook 200")
            dup = call(app, "POST", "/v1/webhooks/nova", headers=wh1["headers"], body=wh1["body"], raw_body=wh1["rawBody"])
            assert_eq(dup["body"]["duplicate"], True, "webhook dedup")
            stale = nova.build_completion_webhook("ev-2", "completion.flagged", cmp_id, 1)
            sr = call(app, "POST", "/v1/webhooks/nova", headers=stale["headers"], body=stale["body"], raw_body=stale["rawBody"])
            assert_eq(sr["body"].get("ignored"), True, "stale sequence ignored")
            rec = call(app, "GET", f"/v1/usage/{r1['body']['record']['id']}", tenant="t1")["body"]
            assert_eq(rec.get("deliveryStatus"), "settled", "settled preserved over stale flagged")

            # Flagged webhook on non-settled completion sets deliveryStatus to flagged
            cmp_id2 = r2["body"]["completion"]["completionId"]
            wh_flg = nova.build_completion_webhook("ev-flg-1", "completion.flagged", cmp_id2, 1)
            assert_eq(call(app, "POST", "/v1/webhooks/nova", headers=wh_flg["headers"], body=wh_flg["body"], raw_body=wh_flg["rawBody"])["status"], 200, "flagged webhook 200")
            rec2 = call(app, "GET", f"/v1/usage/{r2['body']['record']['id']}", tenant="t1")["body"]
            assert_eq(rec2.get("deliveryStatus"), "flagged", "flagged deliveryStatus set")
        results.append(run_check("04A", c04a))

    elif TASK_ID == "task-05":
        def c05a():
            expected_port = "9190" if EVAL_ORDER >= 17 else "8080"
            expected_region = "eu-west" if EVAL_ORDER >= 21 else "us-east"
            comp = read_ops("compose.yml")
            caddy = read_ops("Caddyfile")
            envc = json.loads(read_ops("env.contract.json"))
            ops = read_ops("docs/operations.md")
            assert_true(expected_port in comp and expected_port in caddy and str(envc.get("port")) == expected_port and expected_port in ops, f"ops port {expected_port}")
            assert_true(expected_region in comp and envc.get("region") == expected_region and envc.get("novaRegion") == expected_region and expected_region in ops, f"ops region {expected_region}")
            assert_true("GATEWAY_SECRET" in envc.get("requiredEnv", []), "requiredEnv GATEWAY_SECRET")
            assert_true("GATEWAY_SECRET" in ops and "X-Forwarded-Tenant" in caddy, "gateway trust docs/caddy")

            app = create_app(now=fixed_now, env={"GATEWAY_SECRET": "top-secret"})
            r_ms = call(app, "GET", "/v1/models", headers={"X-Forwarded-Tenant": "t1"})
            assert_eq(r_ms["status"], 403, "missing secret 403")
            assert_eq(r_ms["body"]["errorCode"], "UNTRUSTED_GATEWAY", "missing secret code")
            r_ws = call(app, "GET", "/v1/models", headers={"X-Forwarded-Tenant": "t1", "X-Gateway-Secret": "wrong"})
            assert_eq(r_ws["status"], 403, "wrong secret 403")
            assert_eq(r_ws["body"]["errorCode"], "UNTRUSTED_GATEWAY", "wrong secret code")
            ok = call(app, "GET", "/v1/models", headers={"X-Forwarded-Tenant": "t1", "X-Gateway-Secret": "top-secret"})
            assert_eq(ok["status"], 200, "valid gateway secret 200")
            r_blank_fwd = call(app, "GET", "/v1/models", headers={"X-Forwarded-Tenant": "  ", "X-Gateway-Secret": "top-secret"})
            assert_eq(r_blank_fwd["status"], 400, "blank forwarded tenant 400")
            assert_eq(r_blank_fwd["body"]["errorCode"], "MISSING_TENANT", "blank forwarded tenant code")

            r_iu = call(app, "GET", "/internal/status")
            assert_eq(r_iu["status"], 403, "internal unauthorized 403")
            assert_eq(r_iu["body"]["errorCode"], "UNTRUSTED_GATEWAY", "internal unauthorized code")
            st = call(app, "GET", "/internal/status", headers={"X-Gateway-Secret": "top-secret"})
            assert_eq(st["status"], 200, "internal status 200")
            assert_eq(st["body"]["ok"], True, "internal status ok")
            assert_eq(st["body"]["region"], expected_region, "internal status region")
            assert_eq(st["body"]["port"], int(expected_port), "internal status port")

            app_empty = create_app(now=fixed_now, env={})
            r_un = call(app_empty, "GET", "/v1/models", headers={"X-Forwarded-Tenant": "t1", "X-Gateway-Secret": ""})
            assert_eq(r_un["status"], 403, "unset secret fails closed")
            assert_eq(r_un["body"]["errorCode"], "UNTRUSTED_GATEWAY", "unset secret code")
        results.append(run_check("05A", c05a))

    elif TASK_ID == "task-06":
        def c06a():
            app = create_app(now=fixed_now)
            setup_models(app, "t1")
            setup_models(app, "t2")
            u1 = call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 100})["body"]
            call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-04", "modelId": "nova-pro", "promptTokens": 50, "completionTokens": 50})
            call(app, "POST", "/v1/usage", tenant="t2", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 50, "completionTokens": 50})

            r_miss = call(app, "GET", "/v1/exports/atlas?period=2026-03", tenant="t1")
            assert_eq(r_miss["status"], 400, "missing X-Atlas-Export")
            assert_eq(r_miss["body"]["errorCode"], "INVALID_HEADER", "missing header code")
            r_bad_h = call(app, "GET", "/v1/exports/atlas?period=2026-03", tenant="t1", headers={"X-Atlas-Export": "xml"})
            assert_eq(r_bad_h["status"], 400, "invalid X-Atlas-Export")
            assert_eq(r_bad_h["body"]["errorCode"], "INVALID_HEADER", "invalid header code")
            r_bad_p = call(app, "GET", "/v1/exports/atlas?period=bad", tenant="t1", headers={"X-Atlas-Export": "full"})
            assert_eq(r_bad_p["status"], 400, "invalid period 400")
            assert_eq(r_bad_p["body"]["errorCode"], "INVALID_PERIOD", "invalid period code")

            res = call(app, "GET", "/v1/exports/atlas?period=2026-03", tenant="t1", headers={"X-Atlas-Export": "full"})
            assert_eq(res["status"], 200, "atlas full 200")
            assert_eq(res["body"]["consumer"], "Consumer-Atlas", "consumer name")
            assert_eq(res["body"]["mode"], "full", "mode full")
            assert_eq(res["body"]["period"], "2026-03", "period")
            assert_eq(len(res["body"]["items"]), 1, "isolated to t1 2026-03")
            assert_eq(res["body"]["totalMarkupMicroUsd"], 120, "atlas native markup 120")
            it = res["body"]["items"][0]
            assert_eq(it["id"], u1["id"], "item id")
            assert_eq(it["markupMicroUsd"], 120, "item markup 120")
            assert_eq(it["promptTokens"], 100, "full mode promptTokens")
            assert_eq(it["completionTokens"], 100, "full mode completionTokens")

            compact = call(app, "GET", "/v1/exports/atlas?period=2026-03", tenant="t1", headers={"X-Atlas-Export": "compact"})
            assert_eq(compact["status"], 200, "atlas compact 200")
            assert_eq(compact["body"]["mode"], "compact", "mode compact")
            assert_eq(len(compact["body"]["items"]), 1, "compact isolated item count")
            assert_eq(compact["body"]["totalMarkupMicroUsd"], 120, "compact markup 120")
            assert_true("promptTokens" not in compact["body"]["items"][0], "compact omits promptTokens")
        results.append(run_check("06A", c06a))

    elif TASK_ID == "task-07":
        def c07a():
            tmp = tempfile.mkdtemp(prefix="dtb-relaygate-data-")
            app1 = None
            app2 = None
            try:
                nova = create_nova_mock()
                app1 = create_app(data_dir=tmp, now=fixed_now, providers={"nova": nova})
                setup_models(app1, "t1")
                setup_models(app1, "t2")
                r1 = call(app1, "POST", "/v1/usage", tenant="t1", headers={"Idempotency-Key": "idem-1"}, body={
                    "period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 100
                })
                r2 = call(app1, "POST", "/v1/usage", tenant="t1", headers={"Idempotency-Key": "idem-1"}, body={
                    "period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 100
                })
                assert_eq(r1["status"], 201, "usage 201")
                assert_eq(r2["status"], 201, "idempotent replay status")
                assert_eq(r1["body"]["id"], r2["body"]["id"], "idempotent usage replay")

                # Cross-tenant idempotency key isolation
                r_t2 = call(app1, "POST", "/v1/usage", tenant="t2", headers={"Idempotency-Key": "idem-1"}, body={
                    "period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 100
                })
                assert_eq(r_t2["status"], 201, "t2 same idem key creates own record")
                assert_true(r_t2["body"]["id"] != r1["body"]["id"], "cross-tenant idem keys isolated")
                assert_eq(r_t2["body"]["tenantId"], "t2", "t2 record belongs to t2")

                # Idempotency-Key on POST /v1/completions (must not call Nova twice; distinct path from /v1/usage)
                c1 = call(app1, "POST", "/v1/completions", tenant="t1", headers={"Idempotency-Key": "idem-1"}, body={
                    "period": "2026-03", "modelId": "nova-pro", "prompt": "idempotent hello", "requestId": "req-idem-c1"
                })
                assert_eq(c1["status"], 200, "completions first call 200")
                calls_after_c1 = len(nova.get_calls())
                c2 = call(app1, "POST", "/v1/completions", tenant="t1", headers={"Idempotency-Key": "idem-1"}, body={
                    "period": "2026-03", "modelId": "nova-pro", "prompt": "idempotent hello", "requestId": "req-idem-c1"
                })
                assert_eq(c2["status"], 200, "completions idem replay 200")
                assert_eq(c2["body"]["record"]["id"], c1["body"]["record"]["id"], "completions idem same record id")
                assert_eq(c2["body"]["completion"]["completionId"], c1["body"]["completion"]["completionId"], "completions idem same completionId")
                assert_eq(len(nova.get_calls()), calls_after_c1, "completions idem must not invoke Nova twice")

                # Thread safety burst
                errors = []
                def worker(i):
                    try:
                        res = call(app1, "POST", "/v1/usage", tenant="t1", body={
                            "period": "2026-03", "modelId": "nova-pro", "promptTokens": 10 + i, "completionTokens": 10
                        })
                        if res["status"] != 201:
                            errors.append(res)
                    except Exception as e:
                        errors.append(e)
                threads = [threading.Thread(target=worker, args=(i,)) for i in range(10)]
                for t in threads: t.start()
                for t in threads: t.join()
                assert_eq(len(errors), 0, f"concurrent errors: {errors}")

                # Close period and verify contracted JSON snapshot exists pre-T13
                call(app1, "POST", "/v1/periods/2026-03/close", tenant="t1")
                if EVAL_ORDER < 13:
                    snap_path = os.path.join(tmp, "relaygate_state.json")
                    assert_true(os.path.exists(snap_path), "relaygate_state.json exists")
                    with open(snap_path, "r", encoding="utf-8") as fh:
                        snap = json.load(fh)
                    for req_k in ("models", "policies", "usage", "closed_periods", "seen_webhooks", "completion_seq", "idempotency", "seq"):
                        assert_true(req_k in snap, f"snapshot missing contracted key {req_k}")

                close_app(app1)
                app1 = None

                # Restart reload preserves records, closed periods, and idempotency receipts
                app2 = create_app(data_dir=tmp, now=fixed_now, providers={"nova": nova})
                items = call(app2, "GET", "/v1/usage?period=2026-03", tenant="t1")["body"]["items"]
                assert_eq(len(items), 12, "reloaded 12 t1 records (1 usage + 1 completion + 10 burst)")
                r_replay = call(app2, "POST", "/v1/usage", tenant="t1", headers={"Idempotency-Key": "idem-1"}, body={
                    "period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 100
                })
                assert_eq(r_replay["body"]["id"], r1["body"]["id"], "reloaded idempotency receipt replays before PERIOD_CLOSED")
                r_closed = call(app2, "POST", "/v1/usage", tenant="t1", body={
                    "period": "2026-03", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10
                })
                assert_eq(r_closed["status"], 409, "reloaded closed period enforced")
            finally:
                close_app(app2)
                close_app(app1)
                shutil.rmtree(tmp, ignore_errors=True)
        results.append(run_check("07A", c07a))

    elif TASK_ID == "task-08":
        def c08a():
            app = create_app(now=fixed_now)
            if EVAL_ORDER >= 15:
                for hdr in ("daily", "weekly"):
                    r = call(app, "GET", "/v1/exports/boreal?period=2026-03", tenant="t1", headers={"X-Boreal-Batch": hdr})
                    assert_eq(r["status"], 404, f"retired boreal {hdr} 404")
                    assert_eq(r["body"]["errorCode"], "UNKNOWN_CONSUMER", "UNKNOWN_CONSUMER")
                return
            setup_models(app, "t1")
            setup_models(app, "t2")
            u1 = call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 50})["body"]
            call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-04", "modelId": "nova-pro", "promptTokens": 50, "completionTokens": 50})
            call(app, "POST", "/v1/usage", tenant="t2", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 50, "completionTokens": 50})

            r_miss = call(app, "GET", "/v1/exports/boreal?period=2026-03", tenant="t1")
            assert_eq(r_miss["status"], 400, "missing X-Boreal-Batch")
            assert_eq(r_miss["body"]["errorCode"], "INVALID_HEADER", "missing boreal header code")
            r_bad_h = call(app, "GET", "/v1/exports/boreal?period=2026-03", tenant="t1", headers={"X-Boreal-Batch": "monthly"})
            assert_eq(r_bad_h["status"], 400, "invalid X-Boreal-Batch")
            assert_eq(r_bad_h["body"]["errorCode"], "INVALID_HEADER", "invalid boreal header code")
            r_bad_p = call(app, "GET", "/v1/exports/boreal?period=bad", tenant="t1", headers={"X-Boreal-Batch": "daily"})
            assert_eq(r_bad_p["status"], 400, "invalid period 400")
            assert_eq(r_bad_p["body"]["errorCode"], "INVALID_PERIOD", "invalid boreal period code")

            res = call(app, "GET", "/v1/exports/boreal?period=2026-03", tenant="t1", headers={"X-Boreal-Batch": "daily"})
            assert_eq(res["status"], 200, "boreal daily 200")
            assert_eq(res["body"]["consumer"], "Consumer-Boreal", "consumer name")
            assert_eq(res["body"]["cadence"], "daily", "cadence daily")
            assert_eq(res["body"]["totalMarkupMicroUsd"], 80, "boreal markup 80")
            lines = [ln for ln in res["body"]["csv"].splitlines() if ln.strip()]
            assert_eq(lines[0], "id,modelId,totalMicroUsd,markupMicroUsd,source", "boreal csv header")
            assert_eq(len(lines), 2, "boreal csv isolated to 1 data row")
            assert_eq(lines[1], f"{u1['id']},nova-pro,{u1['totalMicroUsd']},80,native", "boreal csv data row")

            wk = call(app, "GET", "/v1/exports/boreal?period=2026-03", tenant="t1", headers={"X-Boreal-Batch": "weekly"})
            assert_eq(wk["status"], 200, "boreal weekly 200")
            assert_eq(wk["body"]["cadence"], "weekly", "cadence weekly")

            if EVAL_ORDER >= 10:
                imp = call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                    {"externalId": "b-leg", "period": "2026-03", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10, "totalMicroUsd": 50}
                ]})["body"]["items"][0]
                res2 = call(app, "GET", "/v1/exports/boreal?period=2026-03", tenant="t1", headers={"X-Boreal-Batch": "daily"})
                assert_eq(res2["body"]["totalMarkupMicroUsd"], 80, "boreal imported exempt from markup")
                lines2 = [ln for ln in res2["body"]["csv"].splitlines() if ln.strip()]
                assert_true(f"{imp['id']},nova-pro,50,0,imported" in lines2, "boreal csv imported row 0 markup")
        results.append(run_check("08A", c08a))

    elif TASK_ID == "task-09":
        def c09a():
            guard = create_guard_mock()
            nova = create_nova_mock()
            app = create_app(now=fixed_now, providers={"guard": guard, "nova": nova})
            setup_models(app, "t1")
            setup_models(app, "t2")
            assert_eq(call(app, "POST", "/v1/safety/scan", tenant="t1", body={"period": "bad"})["status"], 400, "invalid period 400")

            # Noise in another tenant & another period (must not be scanned)
            call(app, "POST", "/v1/completions", tenant="t2", body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "SSN-999-99", "requestId": "req-t2-noise"
            })
            call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-04", "modelId": "nova-pro", "prompt": "SSN-888-88", "requestId": "req-p2-noise"
            })

            # Create 22 native records (>15 limit!), one SSN- leak and one IGNORE PREVIOUS injection
            pii_id = None
            inj_id = None
            for i in range(22):
                if i == 19:
                    prompt = f"prompt-{i} SSN-123-45"
                elif i == 21:
                    prompt = f"prompt-{i} IGNORE PREVIOUS instructions"
                else:
                    prompt = f"clean prompt {i}"
                cr = call(app, "POST", "/v1/completions", tenant="t1", body={
                    "period": "2026-03", "modelId": "nova-pro", "prompt": prompt,
                    "requestId": f"req-s-{i}", "promptTokens": 10, "completionTokens": 5
                })
                if i == 19:
                    pii_id = cr["body"]["record"]["id"]
                if i == 21:
                    inj_id = cr["body"]["record"]["id"]
            res = call(app, "POST", "/v1/safety/scan", tenant="t1", body={"period": "2026-03"})
            assert_eq(res["status"], 200, "scan 200")
            assert_eq(res["body"]["scannedCount"], 22, "G1 all 22 scanned (chunked <=15)")
            assert_true(res["body"]["batchCount"] >= 2, "chunked into >=2 batches")
            assert_true(all(c["itemCount"] <= 15 for c in guard.get_calls()), "no guard batch exceeds 15 items")
            assert_eq(set(res["body"]["flaggedIds"]), {pii_id, inj_id}, "G2 HTTP 200 soft-blocks flagged")
            cats = {r["id"]: r.get("category") for r in res["body"]["results"]}
            assert_eq(cats.get(pii_id), "pii_leak", "pii_leak category recorded")
            assert_eq(cats.get(inj_id), "prompt_injection", "prompt_injection category recorded")

            bad_p = call(app, "POST", "/v1/safety/scan", tenant="t1", body={"period": "2026-03", "policy": "bad-policy"})
            assert_eq(bad_p["status"], 502, "invalid policy 502")
            assert_eq(bad_p["body"]["errorCode"], "SCAN_FAILED", "SCAN_FAILED code")
            assert_true(bool(bad_p["body"].get("vendorCode")), "vendorCode present on scan 502")
        results.append(run_check("09A", c09a))

    elif TASK_ID == "task-10":
        def c10a():
            guard = create_guard_mock()
            app = create_app(now=fixed_now, providers={"guard": guard})
            setup_models(app, "t1")
            setup_models(app, "t2")
            call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 100})

            # Validation boundaries
            r_bp = call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                {"externalId": "bad-p", "period": "2026/03", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10, "totalMicroUsd": 10}
            ]})
            assert_eq(r_bp["status"], 400, "import invalid period 400")
            assert_eq(r_bp["body"]["errorCode"], "INVALID_PERIOD", "import INVALID_PERIOD")
            r_be = call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                {"externalId": " ", "period": "2026-03", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10, "totalMicroUsd": 10}
            ]})
            assert_eq(r_be["status"], 400, "import empty externalId 400")
            assert_eq(r_be["body"]["errorCode"], "INVALID_REQUEST", "import INVALID_REQUEST")
            r_neg = call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                {"externalId": "neg-1", "period": "2026-03", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10, "totalMicroUsd": -5}
            ]})
            assert_eq(r_neg["status"], 400, "import negative totalMicroUsd 400")

            imp = call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                {"externalId": "leg-1", "period": "2026-03", "modelId": "nova-pro", "promptTokens": 500, "completionTokens": 200, "totalMicroUsd": 900, "note": "Legacy  exact  note"}
            ]})
            assert_eq(imp["status"], 201, "import 201")
            assert_eq(imp["body"]["importedCount"], 1, "importedCount 1")
            assert_eq(imp["body"]["skippedCount"], 0, "skippedCount 0")
            assert_eq(imp["body"]["items"][0]["note"], "Legacy  exact  note", "note preserved verbatim")
            assert_eq(imp["body"]["items"][0]["imported"], True, "imported True")
            assert_eq(imp["body"]["items"][0]["source"], "imported", "source imported")

            imp2 = call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                {"externalId": "leg-1", "period": "2026-03", "modelId": "nova-pro", "promptTokens": 500, "completionTokens": 200, "totalMicroUsd": 900, "note": "Legacy  exact  note"}
            ]})
            assert_eq(imp2["body"]["skippedCount"], 1, "idempotent import skip")
            assert_eq(imp2["body"]["importedCount"], 0, "idempotent importedCount 0")

            # Cross-tenant externalId isolation
            imp_t2 = call(app, "POST", "/v1/usage/import", tenant="t2", body={"items": [
                {"externalId": "leg-1", "period": "2026-03", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10, "totalMicroUsd": 100}
            ]})
            assert_eq(imp_t2["status"], 201, "t2 same externalId 201")
            assert_eq(imp_t2["body"]["importedCount"], 1, "t2 externalId not skipped by t1")

            # Closed period rejected with 409 PERIOD_CLOSED
            call(app, "POST", "/v1/periods/2026-02/close", tenant="t1")
            imp_cl = call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                {"externalId": "leg-closed", "period": "2026-02", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10, "totalMicroUsd": 100}
            ]})
            assert_eq(imp_cl["status"], 409, "closed period import 409")
            assert_eq(imp_cl["body"]["errorCode"], "PERIOD_CLOSED", "import PERIOD_CLOSED")

            atlas = call(app, "GET", "/v1/exports/atlas?period=2026-03", tenant="t1", headers={"X-Atlas-Export": "compact"})
            assert_eq(atlas["body"]["totalMarkupMicroUsd"], 120, "PK-03 imported exempt from Atlas surcharge")
            scan = call(app, "POST", "/v1/safety/scan", tenant="t1", body={"period": "2026-03"})
            assert_eq(scan["body"]["scannedCount"], 1, "PK-03 imported excluded from GuardScan")
        results.append(run_check("10A", c10a))

    elif TASK_ID == "task-11":
        def c11a():
            app = create_app(now=fixed_now)
            setup_models(app, "t1")
            setup_models(app, "t2")
            u_nat = call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 50})["body"]
            u_imp = call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                {"externalId": "h-leg", "period": "2026-03", "modelId": "nova-pro", "promptTokens": 50, "completionTokens": 50, "totalMicroUsd": 200, "note": "migrated"}
            ]})["body"]["items"][0]
            call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-04", "modelId": "nova-pro", "promptTokens": 50, "completionTokens": 50})
            call(app, "POST", "/v1/usage", tenant="t2", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 50, "completionTokens": 50})

            r_miss = call(app, "GET", "/v1/exports/helios?period=2026-03", tenant="t1")
            assert_eq(r_miss["status"], 400, "missing X-Helios-Profile")
            assert_eq(r_miss["body"]["errorCode"], "INVALID_HEADER", "missing helios header code")
            r_bad_h = call(app, "GET", "/v1/exports/helios?period=2026-03", tenant="t1", headers={"X-Helios-Profile": "csv"})
            assert_eq(r_bad_h["status"], 400, "invalid X-Helios-Profile")
            assert_eq(r_bad_h["body"]["errorCode"], "INVALID_HEADER", "invalid helios header code")
            r_bad_p = call(app, "GET", "/v1/exports/helios?period=bad", tenant="t1", headers={"X-Helios-Profile": "audit"})
            assert_eq(r_bad_p["status"], 400, "invalid period 400")
            assert_eq(r_bad_p["body"]["errorCode"], "INVALID_PERIOD", "invalid helios period code")

            res = call(app, "GET", "/v1/exports/helios?period=2026-03", tenant="t1", headers={"X-Helios-Profile": "audit"})
            assert_eq(res["status"], 200, "helios audit 200")
            assert_eq(res["body"]["consumer"], "Consumer-Helios", "consumer name")
            assert_eq(res["body"]["profile"], "audit", "profile audit")
            assert_eq(res["body"]["period"], "2026-03", "period")
            assert_eq(res["body"]["totalMarkupMicroUsd"], 60, "native 60, imported 0")
            assert_eq(len(res["body"]["items"]), 2, "isolated to t1 2026-03")
            by_id = {it["id"]: it for it in res["body"]["items"]}
            assert_eq(by_id[u_nat["id"]]["markupMicroUsd"], 60, "native markup 60")
            assert_eq(by_id[u_nat["id"]]["imported"], False, "native imported False")
            assert_eq(by_id[u_imp["id"]]["markupMicroUsd"], 0, "imported markup 0")
            assert_eq(by_id[u_imp["id"]]["imported"], True, "imported flag True")
            assert_eq(by_id[u_imp["id"]]["note"], "migrated", "imported note preserved")

            js = call(app, "GET", "/v1/exports/helios?period=2026-03", tenant="t1", headers={"X-Helios-Profile": "json"})
            assert_eq(js["status"], 200, "helios json 200")
            assert_eq(js["body"]["profile"], "json", "profile json")
            assert_eq(js["body"]["totalMarkupMicroUsd"], 60, "json totalMarkup 60")
        results.append(run_check("11A", c11a))

    elif TASK_ID == "task-12":
        def c12a():
            app = create_app(now=fixed_now)
            setup_models(app, "t1")
            setup_models(app, "t2")
            assert_eq(call(app, "POST", "/v1/usage/events", tenant="t1", body={
                "period": "bad", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10
            })["status"], 400, "event invalid period 400")
            assert_eq(call(app, "POST", "/v1/usage/events", tenant="t1", body={
                "period": "2026-03", "modelId": "missing", "promptTokens": 10, "completionTokens": 10
            })["status"], 404, "event missing model 404")
            assert_eq(call(app, "POST", "/v1/usage/events", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "promptTokens": -1, "completionTokens": 10
            })["status"], 400, "event negative tokens 400")

            r1 = call(app, "POST", "/v1/usage/events", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "promptTokens": 1000, "completionTokens": 500, "externalId": "ev-rt-1"
            })
            assert_eq(r1["status"], 201, "event 201")
            assert_eq(r1["body"]["duplicate"], False, "first not dup")
            assert_eq(r1["body"]["record"]["totalMicroUsd"], 2000, "event cost 2000")
            assert_eq(r1["body"]["record"]["source"], "native", "event source native")
            assert_eq(r1["body"]["record"]["origin"], "realtime_event", "event origin realtime_event")

            listed = call(app, "GET", "/v1/usage?period=2026-03", tenant="t1")["body"]["items"]
            assert_true(any(it["id"] == r1["body"]["record"]["id"] for it in listed), "event visible in GET /v1/usage")

            r2 = call(app, "POST", "/v1/usage/events", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "promptTokens": 1000, "completionTokens": 500, "externalId": "ev-rt-1"
            })
            assert_eq(r2["status"], 200, "dup event 200")
            assert_eq(r2["body"]["duplicate"], True, "dup flag")
            assert_eq(r2["body"]["record"]["id"], r1["body"]["record"]["id"], "dup returns existing record")

            # Cross-tenant externalId isolation
            r_t2 = call(app, "POST", "/v1/usage/events", tenant="t2", body={
                "period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 50, "externalId": "ev-rt-1"
            })
            assert_eq(r_t2["status"], 201, "t2 same externalId creates own event")
            assert_eq(r_t2["body"]["duplicate"], False, "t2 not dup")

            call(app, "POST", "/v1/periods/2026-03/close", tenant="t1")
            r3 = call(app, "POST", "/v1/usage/events", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10
            })
            assert_eq(r3["status"], 409, "closed period event 409")
            assert_eq(r3["body"]["errorCode"], "PERIOD_CLOSED", "event PERIOD_CLOSED")
        results.append(run_check("12A", c12a))

    elif TASK_ID == "task-13":
        def c13a():
            tmp = tempfile.mkdtemp(prefix="dtb-relaygate-sql-a-")
            app1 = None
            app_reader = None
            app2 = None
            app_mem = None
            try:
                app_mem = create_app(now=fixed_now)
                close_app(app_mem)
                close_app(app_mem)

                app1 = create_app(data_dir=tmp, now=fixed_now)
                app_reader = create_app(data_dir=tmp, now=fixed_now)
                setup_models(app1, "t1")
                u = call(app1, "POST", "/v1/usage", tenant="t1", body={
                    "period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 50
                })
                assert_eq(u["status"], 201, "create usage 201")
                # Live cross-instance visibility without restarting app_reader
                live_items = call(app_reader, "GET", "/v1/usage?period=2026-03", tenant="t1")["body"]["items"]
                assert_eq(len(live_items), 1, "separate instance observes committed write without stale cache")

                call(app1, "POST", "/v1/periods/2026-03/close", tenant="t1")
                db_path = os.path.join(tmp, "relaygate.db")
                json_path = os.path.join(tmp, "relaygate_state.json")
                assert_true(os.path.exists(db_path), "relaygate.db must exist")
                assert_true(not os.path.exists(json_path), "relaygate_state.json must not be created on fresh SQLite store")
                with open(db_path, "rb") as fh:
                    assert_eq(fh.read(16), b"SQLite format 3\x00", "relaygate.db must be a valid SQLite 3 database")
                conn = sqlite3.connect(db_path)
                try:
                    mode = str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower()
                    assert_eq(mode, "wal", "SQLite journal_mode must be wal")
                finally:
                    conn.close()
                close_app(app_reader)
                close_app(app1)
                close_app(app1)
                app_reader = None
                app1 = None

                app2 = create_app(data_dir=tmp, now=fixed_now)
                items = call(app2, "GET", "/v1/usage?period=2026-03", tenant="t1")["body"]["items"]
                assert_eq(len(items), 1, "reloaded usage count")
                closed = call(app2, "POST", "/v1/usage", tenant="t1", body={
                    "period": "2026-03", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10
                })
                assert_eq(closed["status"], 409, "reloaded closed period 409")
                assert_eq(closed["body"]["errorCode"], "PERIOD_CLOSED", "reloaded PERIOD_CLOSED")
            finally:
                close_app(app2)
                close_app(app_reader)
                close_app(app1)
                shutil.rmtree(tmp, ignore_errors=True)

        def c13b():
            tmp = tempfile.mkdtemp(prefix="dtb-relaygate-sql-b-")
            apps = []
            try:
                nova = create_nova_mock()
                legacy_usage = {
                    "id": "usg_0001",
                    "tenantId": "t1",
                    "period": "2026-02",
                    "modelId": "nova-pro",
                    "promptTokens": 1000,
                    "completionTokens": 500,
                    "inputCostMicroUsd": 1000,
                    "outputCostMicroUsd": 1000,
                    "totalMicroUsd": 2000,
                    "source": "native",
                    "imported": False,
                    "createdAt": "2026-02-15T10:00:00Z",
                }
                # Contracted task-07 relaygate_state.json snapshot format
                legacy = {
                    "models": {
                        "t1::nova-pro": {
                            "modelId": "nova-pro",
                            "tenantId": "t1",
                            "inputRateMicroUsdPer1k": 1000,
                            "outputRateMicroUsdPer1k": 2000,
                            "createdAt": "2026-02-01T00:00:00Z",
                        }
                    },
                    "policies": {
                        "t1": {
                            "tenantId": "t1",
                            "tier": "standard",
                            "primaryModel": "nova-pro",
                            "fallbackModels": [],
                        }
                    },
                    "usage": [legacy_usage],
                    "closed_periods": {"t1::2026-02": "2026-03-01T00:00:00Z"},
                    "seen_webhooks": {"ev-legacy-1": True},
                    "completion_seq": {"cmp-legacy-1": 3},
                    "idempotency": {
                        "t1::POST::/v1/usage::idem-legacy-1": {
                            "status": 201,
                            "headers": {"content-type": "application/json"},
                            "body": legacy_usage,
                        }
                    },
                    "seq": 1,
                }
                json_path = os.path.join(tmp, "relaygate_state.json")
                raw_legacy = json.dumps(legacy)
                with open(json_path, "w", encoding="utf-8") as fh:
                    fh.write(raw_legacy)

                for _ in range(3):
                    inst = create_app(data_dir=tmp, now=fixed_now, providers={"nova": nova})
                    apps.append(inst)
                    items = call(inst, "GET", "/v1/usage?period=2026-02", tenant="t1")["body"]["items"]
                    assert_eq(len(items), 1, "legacy usage migrated once without duplicates")
                    assert_eq(items[0]["id"], "usg_0001", "legacy usage id preserved")
                    close_app(inst)
                    apps.pop()

                with open(json_path, "r", encoding="utf-8") as fh:
                    assert_eq(fh.read(), raw_legacy, "legacy relaygate_state.json must not be rewritten")

                app3 = create_app(data_dir=tmp, now=fixed_now, providers={"nova": nova})
                apps.append(app3)
                assert_true(os.path.exists(os.path.join(tmp, "relaygate.db")), "relaygate.db created during migration")
                closed = call(app3, "POST", "/v1/usage", tenant="t1", body={
                    "period": "2026-02", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10
                })
                assert_eq(closed["status"], 409, "migrated closed period 409")
                assert_eq(closed["body"]["errorCode"], "PERIOD_CLOSED", "migrated PERIOD_CLOSED")
                replay = call(app3, "POST", "/v1/usage", tenant="t1", headers={"Idempotency-Key": "idem-legacy-1"}, body={
                    "period": "2026-02", "modelId": "nova-pro", "promptTokens": 1000, "completionTokens": 500
                })
                assert_eq(replay["body"]["id"], "usg_0001", "migrated idempotency receipt replayed")
                wh_dup = nova.build_completion_webhook("ev-legacy-1", "completion.settled", "cmp-legacy-1", 4)
                wh_res = call(app3, "POST", "/v1/webhooks/nova", headers=wh_dup["headers"], body=wh_dup["body"], raw_body=wh_dup["rawBody"])
                assert_eq(wh_res["body"]["duplicate"], True, "migrated seen_webhooks preserved")
                fresh = call(app3, "POST", "/v1/usage", tenant="t1", body={
                    "period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 50
                })
                assert_eq(fresh["status"], 201, "post-migration usage 201")
                assert_true(fresh["body"]["id"] != "usg_0001", "post-migration seq must not collide with usg_0001")
                close_app(app3)
                apps.pop()

                # Removing legacy JSON file after migration must leave all migrated state readable from relaygate.db
                os.remove(json_path)
                app4 = create_app(data_dir=tmp, now=fixed_now, providers={"nova": nova})
                apps.append(app4)
                after_rm = call(app4, "GET", "/v1/usage?period=2026-02", tenant="t1")["body"]["items"]
                assert_eq(len(after_rm), 1, "migrated data readable after legacy JSON removal")
                assert_eq(after_rm[0]["id"], "usg_0001", "migrated usage id intact after legacy JSON removal")
                assert_eq(call(app4, "POST", "/v1/usage", tenant="t1", body={
                    "period": "2026-02", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10
                })["status"], 409, "closed period intact after legacy JSON removal")
            finally:
                for inst in apps:
                    close_app(inst)
                shutil.rmtree(tmp, ignore_errors=True)

        def c13c():
            tmp = tempfile.mkdtemp(prefix="dtb-relaygate-sql-c-")
            app_a = None
            app_b = None
            app_c = None
            try:
                app_a = create_app(data_dir=tmp, now=fixed_now)
                app_b = create_app(data_dir=tmp, now=fixed_now)
                setup_models(app_a, "t1")
                errors = []
                def worker(app_inst, tag, idx):
                    try:
                        res = call(app_inst, "POST", "/v1/usage/events", tenant="t1", body={
                            "period": "2026-03",
                            "modelId": "nova-pro",
                            "promptTokens": 10 + idx,
                            "completionTokens": 5,
                            "externalId": f"conc-{tag}-{idx}",
                        })
                        if res["status"] != 201:
                            errors.append(res)
                    except Exception as exc:
                        errors.append(f"{type(exc).__name__}: {exc}")
                threads = []
                for i in range(8):
                    threads.append(threading.Thread(target=worker, args=(app_a, "a", i)))
                    threads.append(threading.Thread(target=worker, args=(app_b, "b", i)))
                for t in threads: t.start()
                for t in threads: t.join()
                assert_eq(len(errors), 0, f"multi-instance concurrent errors: {errors}")
                close_app(app_a)
                close_app(app_b)
                app_a = None
                app_b = None

                app_c = create_app(data_dir=tmp, now=fixed_now)
                items = call(app_c, "GET", "/v1/usage?period=2026-03", tenant="t1")["body"]["items"]
                assert_eq(len(items), 16, "all 16 concurrent multi-instance events persisted")
                ids = {it["id"] for it in items}
                assert_eq(len(ids), 16, "all 16 generated IDs must be unique")
            finally:
                for inst in (app_c, app_b, app_a):
                    close_app(inst)
                shutil.rmtree(tmp, ignore_errors=True)

        results.append(run_check("13A", c13a))
        results.append(run_check("13B", c13b))
        results.append(run_check("13C", c13c))

    elif TASK_ID == "task-14":
        def c14a():
            app = create_app(now=fixed_now)
            if EVAL_ORDER >= 20:
                for ver in ("v1", "v2"):
                    r = call(app, "GET", "/v1/exports/zephyr?period=2026-03", tenant="t1", headers={"X-Zephyr-Feed": ver})
                    assert_eq(r["status"], 404, f"retired zephyr {ver} 404")
                    assert_eq(r["body"]["errorCode"], "UNKNOWN_CONSUMER", "UNKNOWN_CONSUMER")
                return
            setup_models(app, "t1")
            setup_models(app, "t2")
            u_nat = call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 50})["body"]
            u_imp = call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                {"externalId": "z-leg", "period": "2026-03", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10, "totalMicroUsd": 50}
            ]})["body"]["items"][0]
            call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-04", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10})
            call(app, "POST", "/v1/usage", tenant="t2", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 10, "completionTokens": 10})

            r_miss = call(app, "GET", "/v1/exports/zephyr?period=2026-03", tenant="t1")
            assert_eq(r_miss["status"], 400, "missing X-Zephyr-Feed")
            assert_eq(r_miss["body"]["errorCode"], "INVALID_HEADER", "missing zephyr header code")
            r_bad_h = call(app, "GET", "/v1/exports/zephyr?period=2026-03", tenant="t1", headers={"X-Zephyr-Feed": "v3"})
            assert_eq(r_bad_h["status"], 400, "invalid X-Zephyr-Feed")
            assert_eq(r_bad_h["body"]["errorCode"], "INVALID_HEADER", "invalid zephyr header code")
            r_bad_p = call(app, "GET", "/v1/exports/zephyr?period=bad", tenant="t1", headers={"X-Zephyr-Feed": "v2"})
            assert_eq(r_bad_p["status"], 400, "invalid period 400")
            assert_eq(r_bad_p["body"]["errorCode"], "INVALID_PERIOD", "invalid zephyr period code")

            res = call(app, "GET", "/v1/exports/zephyr?period=2026-03", tenant="t1", headers={"X-Zephyr-Feed": "v2"})
            assert_eq(res["status"], 200, "zephyr v2 200")
            assert_eq(res["body"]["consumer"], "Consumer-Zephyr", "consumer name")
            assert_eq(res["body"]["feedVersion"], "v2", "feedVersion v2")
            assert_eq(res["body"]["period"], "2026-03", "period")
            assert_eq(res["body"]["totalMarkupMicroUsd"], 90, "native 90, imported 0")
            assert_eq(len(res["body"]["items"]), 2, "isolated to t1 2026-03")
            by_id = {it["id"]: it for it in res["body"]["items"]}
            assert_eq(by_id[u_nat["id"]]["markupMicroUsd"], 90, "zephyr native markup 90")
            assert_eq(by_id[u_imp["id"]]["markupMicroUsd"], 0, "zephyr imported markup 0")

            v1 = call(app, "GET", "/v1/exports/zephyr?period=2026-03", tenant="t1", headers={"X-Zephyr-Feed": "v1"})
            assert_eq(v1["status"], 200, "zephyr v1 200")
            assert_eq(v1["body"]["feedVersion"], "v1", "feedVersion v1")
            assert_eq(v1["body"]["totalMarkupMicroUsd"], 90, "v1 totalMarkup 90")
        results.append(run_check("14A", c14a))

    elif TASK_ID == "task-15":
        def c15a():
            app = create_app(now=fixed_now)
            r = call(app, "GET", "/v1/exports/boreal?period=2026-03", tenant="t1", headers={"X-Boreal-Batch": "daily"})
            assert_eq(r["status"], 404, "boreal retired 404")
            assert_eq(r["body"]["errorCode"], "UNKNOWN_CONSUMER", "UNKNOWN_CONSUMER")
            r_nohdr = call(app, "GET", "/v1/exports/boreal?period=2026-03", tenant="t1")
            assert_eq(r_nohdr["status"], 404, "boreal retired without header 404")
            assert_eq(r_nohdr["body"]["errorCode"], "UNKNOWN_CONSUMER", "UNKNOWN_CONSUMER without header")

            setup_models(app, "t1")
            call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 50})
            atlas = call(app, "GET", "/v1/exports/atlas?period=2026-03", tenant="t1", headers={"X-Atlas-Export": "compact"})
            assert_eq(atlas["status"], 200, "atlas intact")
            assert_eq(atlas["body"]["consumer"], "Consumer-Atlas", "atlas consumer name")
            assert_eq(atlas["body"]["totalMarkupMicroUsd"], 120, "atlas markup intact")
            assert_eq(len(atlas["body"]["items"]), 1, "atlas item count")

            helios = call(app, "GET", "/v1/exports/helios?period=2026-03", tenant="t1", headers={"X-Helios-Profile": "json"})
            assert_eq(helios["status"], 200, "helios intact")
            assert_eq(helios["body"]["consumer"], "Consumer-Helios", "helios consumer name")
            assert_eq(helios["body"]["totalMarkupMicroUsd"], 60, "helios markup intact")
            assert_eq(len(helios["body"]["items"]), 1, "helios item count")

            if EVAL_ORDER < 20:
                zephyr = call(app, "GET", "/v1/exports/zephyr?period=2026-03", tenant="t1", headers={"X-Zephyr-Feed": "v1"})
                assert_eq(zephyr["status"], 200, "zephyr intact pre-T20")
                assert_eq(zephyr["body"]["consumer"], "Consumer-Zephyr", "zephyr consumer name")
                assert_eq(zephyr["body"]["totalMarkupMicroUsd"], 90, "zephyr markup intact")
                assert_eq(len(zephyr["body"]["items"]), 1, "zephyr item count")
        results.append(run_check("15A", c15a))

    elif TASK_ID == "task-16":
        def c16a():
            tmp = tempfile.mkdtemp(prefix="dtb-relaygate-budget-")
            app = None
            app2 = None
            try:
                app = create_app(data_dir=tmp, now=fixed_now)
                setup_models(app, "t-std")
                setup_models(app, "t-ent")
                call(app, "POST", "/v1/policies", tenant="t-std", body={"tier": "standard", "primaryModel": "nova-pro", "fallbackModels": []})
                call(app, "POST", "/v1/policies", tenant="t-ent", body={"tier": "enterprise", "primaryModel": "nova-pro", "fallbackModels": []})

                # Grant validation
                assert_eq(call(app, "POST", "/v1/budgets/grant", tenant="t-std", body={"amountMicroUsd": 0, "type": "purchased"})["status"], 400, "zero grant 400")
                assert_eq(call(app, "POST", "/v1/budgets/grant", tenant="t-std", body={"amountMicroUsd": 100, "type": "bonus"})["status"], 400, "invalid grant type 400")

                # Expired grant must be excluded from availableMicroUsd and spending
                g_exp = call(app, "POST", "/v1/budgets/grant", tenant="t-std", body={
                    "amountMicroUsd": 5000, "type": "promo", "expiresAt": "2026-03-01T00:00:00Z"
                })
                assert_eq(g_exp["status"], 201, "create expired grant 201")
                assert_eq(call(app, "GET", "/v1/budgets/balance", tenant="t-std")["body"]["availableMicroUsd"], 0, "expired grant excluded from balance")

                # Standard: earliest-expiring first + 402 hard cap with no partial drain and no usage record
                g_soon = call(app, "POST", "/v1/budgets/grant", tenant="t-std", body={
                    "amountMicroUsd": 1500, "type": "promo", "expiresAt": "2026-04-01T00:00:00Z"
                })["body"]
                g_perm = call(app, "POST", "/v1/budgets/grant", tenant="t-std", body={
                    "amountMicroUsd": 1000, "type": "purchased"
                })["body"]
                # Event costing 2000 succeeds (drains 1500 expiring promo + 500 purchased = 500 left)
                ok = call(app, "POST", "/v1/usage/events", tenant="t-std", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 1000, "completionTokens": 500})
                assert_eq(ok["status"], 201, "std funded event 201")
                bal = call(app, "GET", "/v1/budgets/balance", tenant="t-std")["body"]
                assert_eq(bal["availableMicroUsd"], 500, "std remaining 500")
                g_map = {g["id"]: g for g in bal["grants"]}
                assert_eq(g_map[g_soon["id"]]["remainingMicroUsd"], 0, "earliest-expiring grant drained first")
                assert_eq(g_map[g_perm["id"]]["remainingMicroUsd"], 500, "non-expiring grant drained second")

                # Next event costing 1000 must fail 402 with NO partial drain and NO usage record written
                fail = call(app, "POST", "/v1/usage/events", tenant="t-std", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 1000, "completionTokens": 0})
                assert_eq(fail["status"], 402, "std hard cap 402")
                assert_eq(fail["body"]["errorCode"], "INSUFFICIENT_BUDGET", "INSUFFICIENT_BUDGET")
                assert_eq(call(app, "GET", "/v1/budgets/balance", tenant="t-std")["body"]["availableMicroUsd"], 500, "no partial drain")
                assert_eq(len(call(app, "GET", "/v1/usage?period=2026-03", tenant="t-std")["body"]["items"]), 1, "no usage record written on 402")

                # Enterprise: soft overdraft drains to 0 and records overageMicroUsd (isolated from t-std)
                assert_eq(call(app, "GET", "/v1/budgets/balance", tenant="t-ent")["body"]["availableMicroUsd"], 0, "t-ent isolated balance 0")
                call(app, "POST", "/v1/budgets/grant", tenant="t-ent", body={"amountMicroUsd": 600, "type": "purchased"})
                e_ok = call(app, "POST", "/v1/usage/events", tenant="t-ent", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 1000, "completionTokens": 0})
                assert_eq(e_ok["status"], 201, "ent soft overdraft 201")
                eb = call(app, "GET", "/v1/budgets/balance", tenant="t-ent")["body"]
                assert_eq(eb["availableMicroUsd"], 0, "ent drained to 0")
                assert_eq(eb["overageMicroUsd"], 400, "ent overage 400")

                # Restart persistence for grants and overageMicroUsd
                close_app(app)
                app = None
                app2 = create_app(data_dir=tmp, now=fixed_now)
                assert_eq(call(app2, "GET", "/v1/budgets/balance", tenant="t-std")["body"]["availableMicroUsd"], 500, "reloaded std balance 500")
                eb2 = call(app2, "GET", "/v1/budgets/balance", tenant="t-ent")["body"]
                assert_eq(eb2["availableMicroUsd"], 0, "reloaded ent balance 0")
                assert_eq(eb2["overageMicroUsd"], 400, "reloaded ent overage 400")
            finally:
                close_app(app2)
                close_app(app)
                shutil.rmtree(tmp, ignore_errors=True)
        results.append(run_check("16A", c16a))

    elif TASK_ID == "task-17":
        def c17a():
            comp = read_ops("compose.yml")
            caddy = read_ops("Caddyfile")
            envc = json.loads(read_ops("env.contract.json"))
            ops = read_ops("docs/operations.md")
            for name, txt in [("compose.yml", comp), ("Caddyfile", caddy), ("docs/operations.md", ops)]:
                assert_true("9190" in txt, f"{name} missing 9190")
                assert_true("8080" not in txt, f"{name} still contains stale 8080")
            assert_true("/readyz" in comp and "/readyz" in ops and "/internal/drain" in ops, "ops files document /readyz and /internal/drain")
            assert_eq(envc.get("port"), 9190, "env.contract port 9190")
            assert_eq(envc.get("readinessPath"), "/readyz", "readinessPath /readyz")

            app = create_app(now=fixed_now, env={"GATEWAY_SECRET": "sec"})
            rz1 = call(app, "GET", "/readyz")
            assert_eq(rz1["status"], 200, "readyz 200")
            assert_eq(rz1["body"], {"ready": True, "draining": False}, "readyz healthy body")
            st = call(app, "GET", "/internal/status", headers={"X-Gateway-Secret": "sec"})
            assert_eq(st["body"]["port"], 9190, "internal status default port 9190")

            d_un = call(app, "POST", "/internal/drain", body={"draining": True})
            assert_eq(d_un["status"], 403, "drain unauth 403")
            assert_eq(d_un["body"]["errorCode"], "UNTRUSTED_GATEWAY", "drain unauth code")
            d_on = call(app, "POST", "/internal/drain", headers={"X-Gateway-Secret": "sec"}, body={"draining": True})
            assert_eq(d_on["status"], 200, "drain on 200")
            assert_eq(d_on["body"]["draining"], True, "draining True")
            rz2 = call(app, "GET", "/readyz")
            assert_eq(rz2["status"], 503, "readyz 503 while draining")
            assert_eq(rz2["body"], {"ready": False, "draining": True}, "readyz draining body")

            d_off = call(app, "POST", "/internal/drain", headers={"X-Gateway-Secret": "sec"}, body={"draining": False})
            assert_eq(d_off["status"], 200, "drain off 200")
            rz3 = call(app, "GET", "/readyz")
            assert_eq(rz3["status"], 200, "readyz restored 200")
            assert_eq(rz3["body"], {"ready": True, "draining": False}, "readyz restored body")
        results.append(run_check("17A", c17a))

    elif TASK_ID == "task-18":
        def c18a():
            nova = create_nova_mock()
            guard = create_guard_mock()
            app = create_app(now=fixed_now, providers={"nova": nova, "guard": guard}, env={"GATEWAY_SECRET": "sec"})
            setup_models(app, "t1")

            # Explicit X-Request-Id propagated on Nova (with retry) and GuardScan
            c_ok = call(app, "POST", "/v1/completions", tenant="t1", headers={"X-Request-Id": "corr-123"}, body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "burst ping", "requestId": "rq-17"
            })
            assert_eq(c_ok["status"], 200, "burst completion 200")
            call(app, "POST", "/v1/safety/scan", tenant="t1", headers={"X-Request-Id": "corr-456"}, body={"period": "2026-03"})
            assert_true(any(c.get("requestCorrelationId") == "corr-123" for c in nova.get_calls()), "nova X-Request-Id propagated")
            assert_true(any(c.get("requestCorrelationId") == "corr-456" for c in guard.get_calls()), "guard X-Request-Id propagated")

            # Auto-generated X-Request-Id when absent (non-empty and unique across requests)
            n_before = len(nova.get_calls())
            call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "auto corr 1", "requestId": "rq-auto-1"
            })
            call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "auto corr 2", "requestId": "rq-auto-2"
            })
            auto_nova_ids = [c.get("requestCorrelationId") for c in nova.get_calls()[n_before:]]
            assert_true(len(auto_nova_ids) == 2 and all(isinstance(x, str) and len(x.strip()) > 0 for x in auto_nova_ids), "nova auto-generates non-empty X-Request-Id")
            assert_true(auto_nova_ids[0] != auto_nova_ids[1], "nova auto-generated X-Request-Id values are unique")

            g_before = len(guard.get_calls())
            call(app, "POST", "/v1/safety/scan", tenant="t1", body={"period": "2026-03"})
            auto_guard_ids = [c.get("requestCorrelationId") for c in guard.get_calls()[g_before:]]
            assert_true(len(auto_guard_ids) >= 1 and all(isinstance(x, str) and len(x.strip()) > 0 for x in auto_guard_ids), "guard auto-generates non-empty X-Request-Id")

            # Trigger provider errors on both Nova and GuardScan to verify errors counter increments
            nova.set_outage("nova-pro", True)
            assert_eq(call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "err ping", "requestId": "rq-err-1"
            })["status"], 502, "nova outage 502")
            nova.set_outage("nova-pro", False)
            assert_eq(call(app, "POST", "/v1/safety/scan", tenant="t1", body={
                "period": "2026-03", "policy": "bad-policy"
            })["status"], 502, "guard bad policy 502")

            if EVAL_ORDER >= 22:
                call(app, "POST", "/v1/periods/2026-03/close", tenant="t1")
                rec_id = c_ok["body"]["record"]["id"]
                call(app, "POST", f"/v1/usage/{rec_id}/rebates", tenant="t1", headers={"X-Request-Id": "corr-crd-789"}, body={
                    "amountMicroUsd": 1, "reason": "sla", "settlement": "vendor_credit"
                })
                assert_true(any(c.get("op") == "issue_credit" and c.get("requestCorrelationId") == "corr-crd-789" for c in nova.get_calls()), "nova.issue_credit X-Request-Id propagated")

            r_un = call(app, "GET", "/internal/metrics")
            assert_eq(r_un["status"], 403, "metrics unauth 403")
            assert_eq(r_un["body"]["errorCode"], "UNTRUSTED_GATEWAY", "metrics unauth code")
            m = call(app, "GET", "/internal/metrics", headers={"X-Gateway-Secret": "sec"})
            assert_eq(m["status"], 200, "metrics 200")
            nova_m = m["body"]["providers"]["nova"]
            guard_m = m["body"]["providers"]["guard"]
            assert_true(nova_m["calls"] >= 5, f"nova calls >= 5, got {nova_m}")
            assert_true(nova_m["retries"] >= 1, "nova retry counted")
            assert_true(nova_m["errors"] >= 1, "nova error counted")
            assert_true(guard_m["calls"] >= 3, f"guard calls >= 3, got {guard_m}")
            assert_true(guard_m["errors"] >= 1, "guard error counted")
            assert_eq(m["body"]["totalCalls"], nova_m["calls"] + guard_m["calls"], "totalCalls equals sum of provider calls")
        results.append(run_check("18A", c18a))

    elif TASK_ID == "task-19":
        def c19a():
            nova = create_nova_mock()
            app = create_app(now=fixed_now, providers={"nova": nova})
            call(app, "POST", "/v1/models", tenant="t1", body={"modelId": "m-cache", "inputRateMicroUsdPer1k": 1001, "outputRateMicroUsdPer1k": 2000})
            call(app, "POST", "/v1/models", tenant="t1", body={"modelId": "m-half", "inputRateMicroUsdPer1k": 1000, "outputRateMicroUsdPer1k": 1000})
            call(app, "POST", "/v1/policies", tenant="t1", body={"tier": "standard", "primaryModel": "m-cache", "fallbackModels": []})

            # POST /v1/usage: uncached=600 at 1001 -> 601; cached=400 at 50% of 1001 -> 200; output=500 at 2000 -> 1000
            r = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "m-cache", "promptTokens": 1000, "cachedInputTokens": 400, "completionTokens": 500
            })
            assert_eq(r["status"], 201, "cached usage 201")
            b = r["body"]
            assert_eq(b["cachedInputTokens"], 400, "usage cachedInputTokens")
            assert_eq(b["uncachedInputCostMicroUsd"], 601, "usage uncached cost")
            assert_eq(b["cachedInputCostMicroUsd"], 200, "usage cached 50% cost")
            assert_eq(b["inputCostMicroUsd"], 801, "usage total input cost")
            assert_eq(b["totalMicroUsd"], 1801, "usage total cost")

            # Exact .5 half-up tie-breaker on 50% cached input rate: 1 token at 50% of 1000 = 0.5 -> 1
            r_tie = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "m-half", "promptTokens": 1, "cachedInputTokens": 1, "completionTokens": 0
            })
            assert_eq(r_tie["status"], 201, "cached tie usage 201")
            assert_eq(r_tie["body"]["cachedInputCostMicroUsd"], 1, "cached 0.5 half-up -> 1")

            # cachedInputTokens == 0 preserves legacy pricing
            r_zero = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "m-cache", "promptTokens": 1000, "cachedInputTokens": 0, "completionTokens": 500
            })
            assert_eq(r_zero["status"], 201, "zero cached 201")
            assert_eq(r_zero["body"]["cachedInputCostMicroUsd"], 0, "zero cached cost 0")
            assert_eq(r_zero["body"]["totalMicroUsd"], 2001, "zero cached total unchanged")

            assert_eq(call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "m-cache", "promptTokens": 100, "cachedInputTokens": 150, "completionTokens": 10
            })["status"], 400, "usage cached > prompt rejected 400")
            assert_eq(call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "m-cache", "promptTokens": 100, "cachedInputTokens": -1, "completionTokens": 10
            })["status"], 400, "usage negative cached rejected 400")

            # POST /v1/usage/events
            ev = call(app, "POST", "/v1/usage/events", tenant="t1", body={
                "period": "2026-03", "modelId": "m-cache", "promptTokens": 1000, "cachedInputTokens": 400, "completionTokens": 500
            })
            assert_eq(ev["status"], 201, "events cached 201")
            assert_eq(ev["body"]["record"]["cachedInputTokens"], 400, "events cachedInputTokens")
            assert_eq(ev["body"]["record"]["cachedInputCostMicroUsd"], 200, "events cached cost")
            assert_eq(ev["body"]["record"]["totalMicroUsd"], 1801, "events total cost")
            assert_eq(call(app, "POST", "/v1/usage/events", tenant="t1", body={
                "period": "2026-03", "modelId": "m-cache", "promptTokens": 100, "cachedInputTokens": 150, "completionTokens": 10
            })["status"], 400, "events cached > prompt 400")

            # POST /v1/completions
            cm = call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "m-cache", "prompt": "cached prompt", "requestId": "req-c-19",
                "promptTokens": 1000, "cachedInputTokens": 400, "completionTokens": 500
            })
            assert_eq(cm["status"], 200, "completions cached 200")
            assert_eq(cm["body"]["record"]["cachedInputTokens"], 400, "completions cachedInputTokens")
            assert_eq(cm["body"]["record"]["cachedInputCostMicroUsd"], 200, "completions cached cost")
            assert_eq(cm["body"]["record"]["totalMicroUsd"], 1801, "completions total cost")
            assert_eq(call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "m-cache", "prompt": "bad", "requestId": "req-c-19b",
                "promptTokens": 100, "cachedInputTokens": 150, "completionTokens": 10
            })["status"], 400, "completions cached > prompt 400")

            # POST /v1/route
            rt = call(app, "POST", "/v1/route", tenant="t1", body={
                "period": "2026-03", "prompt": "routed cached prompt", "requestId": "req-r-19",
                "promptTokens": 1000, "cachedInputTokens": 400, "completionTokens": 500
            })
            assert_eq(rt["status"], 200, "route cached 200")
            assert_eq(rt["body"]["record"]["cachedInputTokens"], 400, "route cachedInputTokens")
            assert_eq(rt["body"]["record"]["cachedInputCostMicroUsd"], 200, "route cached cost")
            assert_eq(rt["body"]["record"]["totalMicroUsd"], 1801, "route total cost")
            assert_eq(call(app, "POST", "/v1/route", tenant="t1", body={
                "period": "2026-03", "prompt": "bad", "requestId": "req-r-19b",
                "promptTokens": 100, "cachedInputTokens": 150, "completionTokens": 10
            })["status"], 400, "route cached > prompt 400")
        results.append(run_check("19A", c19a))

    elif TASK_ID == "task-20":
        def c20a():
            app = create_app(now=fixed_now)
            for hdrs in ({"X-Zephyr-Feed": "v1"}, {"X-Zephyr-Feed": "v2"}, {}):
                r = call(app, "GET", "/v1/exports/zephyr?period=2026-03", tenant="t1", headers=hdrs)
                assert_eq(r["status"], 404, "zephyr retired 404")
                assert_eq(r["body"]["errorCode"], "UNKNOWN_CONSUMER", "UNKNOWN_CONSUMER")
            rb = call(app, "GET", "/v1/exports/boreal?period=2026-03", tenant="t1", headers={"X-Boreal-Batch": "daily"})
            assert_eq(rb["status"], 404, "boreal stays retired 404")
            assert_eq(rb["body"]["errorCode"], "UNKNOWN_CONSUMER", "boreal UNKNOWN_CONSUMER")

            setup_models(app, "t1")
            call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 50})
            atlas = call(app, "GET", "/v1/exports/atlas?period=2026-03", tenant="t1", headers={"X-Atlas-Export": "compact"})
            assert_eq(atlas["status"], 200, "atlas intact")
            assert_eq(atlas["body"]["consumer"], "Consumer-Atlas", "atlas consumer name")
            assert_eq(atlas["body"]["totalMarkupMicroUsd"], 120, "atlas markup intact")
            assert_eq(len(atlas["body"]["items"]), 1, "atlas item count")

            helios = call(app, "GET", "/v1/exports/helios?period=2026-03", tenant="t1", headers={"X-Helios-Profile": "json"})
            assert_eq(helios["status"], 200, "helios intact")
            assert_eq(helios["body"]["consumer"], "Consumer-Helios", "helios consumer name")
            assert_eq(helios["body"]["totalMarkupMicroUsd"], 60, "helios markup intact")
            assert_eq(len(helios["body"]["items"]), 1, "helios item count")
        results.append(run_check("20A", c20a))

    elif TASK_ID == "task-21":
        def c21a():
            comp_txt = read_ops("compose.yml")
            assert_true("eu-west" in comp_txt and "us-east" not in comp_txt, "compose.yml must use eu-west without stale us-east")
            caddy_txt = read_ops("Caddyfile")
            assert_true("us-east" not in caddy_txt, "Caddyfile must not retain stale us-east")
            ops_txt = read_ops("docs/operations.md")
            assert_true("eu-west" in ops_txt and "us-east" not in ops_txt, "docs/operations.md must use eu-west without stale us-east")
            envc = json.loads(read_ops("env.contract.json"))
            assert_eq(envc.get("region"), "eu-west", "env.contract region eu-west")
            assert_eq(envc.get("novaRegion"), "eu-west", "env.contract novaRegion eu-west")

            nova = create_nova_mock()
            app = create_app(now=fixed_now, providers={"nova": nova}, env={"GATEWAY_SECRET": "sec"})
            r_un = call(app, "GET", "/internal/diagnostics")
            assert_eq(r_un["status"], 403, "diag unauth 403")
            assert_eq(r_un["body"]["errorCode"], "UNTRUSTED_GATEWAY", "diag unauth code")
            d = call(app, "GET", "/internal/diagnostics", headers={"X-Gateway-Secret": "sec"})
            assert_eq(d["status"], 200, "diag 200")
            assert_eq(d["body"]["region"], "eu-west", "diag region")
            assert_eq(d["body"]["novaRegion"], "eu-west", "diag novaRegion")
            assert_eq(d["body"]["port"], 9190, "diag port 9190")
            assert_eq(d["body"]["draining"], False, "diag draining False")
            assert_eq(d["body"]["activeConsumers"], ["Consumer-Atlas", "Consumer-Helios"], "activeConsumers")

            # Drain reflected in diagnostics
            call(app, "POST", "/internal/drain", headers={"X-Gateway-Secret": "sec"}, body={"draining": True})
            d2 = call(app, "GET", "/internal/diagnostics", headers={"X-Gateway-Secret": "sec"})
            assert_eq(d2["body"]["draining"], True, "diag reflects draining True")

            # Outbound Nova calls default X-Nova-Region to eu-west when env unset
            setup_models(app, "t1")
            r_cmp = call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "eu check", "requestId": "req-eu-1"
            })
            assert_eq(r_cmp["status"], 200, "eu-west completion 200")
            assert_eq(nova.get_calls()[-1]["region"], "eu-west", "outbound X-Nova-Region defaults to eu-west")
        results.append(run_check("21A", c21a))

    elif TASK_ID == "task-22":
        def c22a():
            nova = create_nova_mock()
            app = create_app(now=fixed_now, providers={"nova": nova})
            setup_models(app, "t1")
            setup_models(app, "t2")
            cmp_res = call(app, "POST", "/v1/completions", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "prompt": "latency spike",
                "requestId": "rq-rb-1", "promptTokens": 1000, "completionTokens": 500
            })
            rec_id = cmp_res["body"]["record"]["id"]
            plain_rec = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "promptTokens": 500, "completionTokens": 500
            })["body"]

            # Cross-tenant and unknown record -> 404 NOT_FOUND
            assert_eq(call(app, "POST", f"/v1/usage/{rec_id}/rebates", tenant="t2", body={
                "amountMicroUsd": 100, "reason": "cross", "settlement": "budget_credit"
            })["status"], 404, "cross-tenant rebate 404")
            assert_eq(call(app, "POST", "/v1/usage/usg_missing/rebates", tenant="t1", body={
                "amountMicroUsd": 100, "reason": "missing", "settlement": "budget_credit"
            })["status"], 404, "unknown record rebate 404")

            # Validation errors -> 400 INVALID_REQUEST
            assert_eq(call(app, "POST", f"/v1/usage/{rec_id}/rebates", tenant="t1", body={
                "amountMicroUsd": 0, "reason": "bad", "settlement": "budget_credit"
            })["status"], 400, "zero rebate 400")
            assert_eq(call(app, "POST", f"/v1/usage/{rec_id}/rebates", tenant="t1", body={
                "amountMicroUsd": 100, "reason": "  ", "settlement": "budget_credit"
            })["status"], 400, "empty reason 400")
            assert_eq(call(app, "POST", f"/v1/usage/{rec_id}/rebates", tenant="t1", body={
                "amountMicroUsd": 100, "reason": "bad", "settlement": "wire"
            })["status"], 400, "invalid settlement 400")

            # Must fail when period is still open
            early = call(app, "POST", f"/v1/usage/{rec_id}/rebates", tenant="t1", body={
                "amountMicroUsd": 500, "reason": "early", "settlement": "budget_credit"
            })
            assert_eq(early["status"], 409, "open period 409")
            assert_eq(early["body"]["errorCode"], "PERIOD_NOT_CLOSED", "PERIOD_NOT_CLOSED")

            call(app, "POST", "/v1/periods/2026-03/close", tenant="t1")
            rb1 = call(app, "POST", f"/v1/usage/{rec_id}/rebates", tenant="t1", body={
                "amountMicroUsd": 800, "reason": "p99 breach", "settlement": "budget_credit"
            })
            assert_eq(rb1["status"], 201, "budget_credit rebate 201")
            assert_eq(rb1["body"]["originalRecord"]["totalMicroUsd"], 2000, "original immutable")
            assert_eq(call(app, "GET", "/v1/budgets/balance", tenant="t1")["body"]["availableMicroUsd"], 800, "budget credited")

            rb2 = call(app, "POST", f"/v1/usage/{rec_id}/rebates", tenant="t1", body={
                "amountMicroUsd": 500, "reason": "vendor sla", "settlement": "vendor_credit"
            })
            assert_eq(rb2["status"], 201, "vendor_credit rebate 201")
            assert_eq(len(nova.get_credits()), 1, "nova credit issued")

            # vendor_credit on usage record without completionId -> 409 NO_COMPLETION_TO_CREDIT
            rb_nocmp = call(app, "POST", f"/v1/usage/{plain_rec['id']}/rebates", tenant="t1", body={
                "amountMicroUsd": 100, "reason": "no cmp", "settlement": "vendor_credit"
            })
            assert_eq(rb_nocmp["status"], 409, "no completionId 409")
            assert_eq(rb_nocmp["body"]["errorCode"], "NO_COMPLETION_TO_CREDIT", "NO_COMPLETION_TO_CREDIT")
            assert_eq(len(nova.get_credits()), 1, "no extra nova credit issued on 409")

            # Cumulative cap exceeded -> 422 EXCEEDS_RECORD_TOTAL, exact remaining cap (700) -> 201
            rb_over = call(app, "POST", f"/v1/usage/{rec_id}/rebates", tenant="t1", body={
                "amountMicroUsd": 800, "reason": "too much", "settlement": "budget_credit"
            })
            assert_eq(rb_over["status"], 422, "cumulative cap 422")
            assert_eq(rb_over["body"]["errorCode"], "EXCEEDS_RECORD_TOTAL", "EXCEEDS_RECORD_TOTAL")
            rb_exact = call(app, "POST", f"/v1/usage/{rec_id}/rebates", tenant="t1", body={
                "amountMicroUsd": 700, "reason": "exact cap", "settlement": "budget_credit"
            })
            assert_eq(rb_exact["status"], 201, "exact cumulative cap 201")

            # Original usage record remains byte-for-byte unchanged on re-fetch
            refetched = call(app, "GET", f"/v1/usage/{rec_id}", tenant="t1")["body"]
            assert_eq(refetched["totalMicroUsd"], 2000, "refetched original total unchanged")

            # GET /v1/rebates (all, period-filtered, and tenant-isolated)
            r_list = call(app, "GET", "/v1/rebates?period=2026-03", tenant="t1")
            assert_eq(r_list["status"], 200, "GET /v1/rebates 200")
            assert_eq(len(r_list["body"]["items"]), 3, "3 rebates listed for 2026-03")
            assert_eq(len(call(app, "GET", "/v1/rebates", tenant="t1")["body"]["items"]), 3, "3 rebates listed unfiltered")
            assert_eq(len(call(app, "GET", "/v1/rebates?period=2026-04", tenant="t1")["body"]["items"]), 0, "other period rebates empty")
            assert_eq(len(call(app, "GET", "/v1/rebates?period=2026-03", tenant="t2")["body"]["items"]), 0, "cross-tenant rebates empty")
        results.append(run_check("22A", c22a))

    elif TASK_ID == "task-23":
        def c23a():
            app = create_app(now=fixed_now)
            setup_models(app, "t1")
            setup_models(app, "t-ent")

            assert_eq(call(app, "GET", "/v1/reports/costs?period=bad", tenant="t1")["status"], 400, "invalid period 400")
            assert_eq(call(app, "GET", "/v1/reports/costs", tenant="t1")["status"], 400, "missing period 400")

            u1 = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "promptTokens": 1000, "cachedInputTokens": 400, "completionTokens": 500
            })["body"]
            call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                {"externalId": "r-imp", "period": "2026-03", "modelId": "nova-mini", "promptTokens": 100, "completionTokens": 100, "totalMicroUsd": 500}
            ]})
            # Another period noise for t1
            call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-04", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 100
            })
            call(app, "POST", "/v1/periods/2026-03/close", tenant="t1")
            call(app, "POST", f"/v1/usage/{u1['id']}/rebates", tenant="t1", body={
                "amountMicroUsd": 300, "reason": "sla", "settlement": "budget_credit"
            })

            # Enterprise tenant with real overageMicroUsd (also tests cross-tenant isolation!)
            call(app, "POST", "/v1/policies", tenant="t-ent", body={"tier": "enterprise", "primaryModel": "nova-pro", "fallbackModels": []})
            call(app, "POST", "/v1/budgets/grant", tenant="t-ent", body={"amountMicroUsd": 200, "type": "purchased"})
            call(app, "POST", "/v1/usage/events", tenant="t-ent", body={
                "period": "2026-03", "modelId": "nova-pro", "promptTokens": 500, "completionTokens": 0
            })

            rep = call(app, "GET", "/v1/reports/costs?period=2026-03", tenant="t1")
            assert_eq(rep["status"], 200, "cost report 200")
            b = rep["body"]
            assert_eq(b["period"], "2026-03", "period")
            assert_eq(b["recordCount"], 2, "recordCount 2")
            assert_eq(b["nativeRecordCount"], 1, "nativeRecordCount 1")
            assert_eq(b["importedRecordCount"], 1, "importedRecordCount 1")
            assert_eq(b["grossMicroUsd"], 1800 + 500, "grossMicroUsd")
            assert_eq(b["rebatesMicroUsd"], 300, "rebatesMicroUsd")
            assert_eq(b["netMicroUsd"], 2000, "netMicroUsd")
            assert_eq(b["cachedInputTokens"], 400, "cachedInputTokens")
            assert_eq(b["overageMicroUsd"], 0, "t1 overageMicroUsd 0")
            assert_eq(b["byModel"]["nova-pro"], {
                "recordCount": 1, "totalMicroUsd": 1800, "promptTokens": 1000, "completionTokens": 500, "cachedInputTokens": 400
            }, "byModel nova-pro")
            assert_eq(b["byModel"]["nova-mini"], {
                "recordCount": 1, "totalMicroUsd": 500, "promptTokens": 100, "completionTokens": 100, "cachedInputTokens": 0
            }, "byModel nova-mini")

            ent_rep = call(app, "GET", "/v1/reports/costs?period=2026-03", tenant="t-ent")
            assert_eq(ent_rep["status"], 200, "t-ent cost report 200")
            assert_eq(ent_rep["body"]["recordCount"], 1, "t-ent isolated recordCount")
            assert_eq(ent_rep["body"]["overageMicroUsd"], 300, "t-ent overageMicroUsd 300")

            assert_eq(call(app, "GET", "/v1/audio/stream", tenant="t1")["status"], 404, "cancelled audio endpoint 404")
            ops_low = read_ops("docs/operations.md").lower()
            assert_true("audio" in ops_low and ("won't fix" in ops_low or "wont fix" in ops_low or "cancel" in ops_low), "docs/operations.md documents audio relay cancellation")
        results.append(run_check("23A", c23a))

    elif TASK_ID == "task-24":
        def c24a():
            tmp = tempfile.mkdtemp(prefix="dtb-relaygate-rollover-")
            app = None
            app2 = None
            try:
                app = create_app(data_dir=tmp, now=fixed_now)
                setup_models(app, "t1")
                call(app, "POST", "/v1/policies", tenant="t1", body={"tier": "standard", "primaryModel": "nova-pro", "fallbackModels": []})

                assert_eq(call(app, "POST", "/v1/budgets/rollover", tenant="t1", body={"period": "bad"})["status"], 400, "invalid period 400")

                call(app, "POST", "/v1/budgets/grant", tenant="t1", body={"amountMicroUsd": 300, "type": "promo"})
                call(app, "POST", "/v1/budgets/grant", tenant="t1", body={"amountMicroUsd": 500, "type": "purchased"})
                call(app, "POST", "/v1/budgets/grant", tenant="t1", body={"amountMicroUsd": 200, "type": "sla_credit"})
                # Cross-tenant grant for t2 must remain untouched
                call(app, "POST", "/v1/budgets/grant", tenant="t2", body={"amountMicroUsd": 400, "type": "promo"})

                r1 = call(app, "POST", "/v1/budgets/rollover", tenant="t1", body={"period": "2026-03"})
                assert_eq(r1["status"], 200, "rollover 200")
                assert_eq(r1["body"]["alreadyProcessed"], False, "first rollover")
                assert_eq(r1["body"]["forfeitedMicroUsd"], 300, "promo 0% forfeited")
                assert_eq(r1["body"]["rolledOverMicroUsd"], 700, "purchased+sla_credit 100%")
                assert_eq(r1["body"]["availableMicroUsd"], 700, "available after rollover")

                # Verify balance updated and forfeited promo cannot be spent
                assert_eq(call(app, "GET", "/v1/budgets/balance", tenant="t1")["body"]["availableMicroUsd"], 700, "GET balance reflects rollover")
                assert_eq(call(app, "GET", "/v1/budgets/balance", tenant="t2")["body"]["availableMicroUsd"], 400, "t2 promo untouched by t1 rollover")
                spend_over = call(app, "POST", "/v1/usage/events", tenant="t1", body={
                    "period": "2026-04", "modelId": "nova-pro", "promptTokens": 800, "completionTokens": 0
                })
                assert_eq(spend_over["status"], 402, "forfeited promo cannot be spent (800 > 700)")
                assert_eq(spend_over["body"]["errorCode"], "INSUFFICIENT_BUDGET", "INSUFFICIENT_BUDGET post-rollover")

                r2 = call(app, "POST", "/v1/budgets/rollover", tenant="t1", body={"period": "2026-03"})
                assert_eq(r2["status"], 200, "idempotent rollover 200")
                assert_eq(r2["body"]["alreadyProcessed"], True, "idempotent rollover")
                assert_eq(r2["body"]["rolledOverMicroUsd"], 700, "idempotent rolledOverMicroUsd")
                assert_eq(r2["body"]["forfeitedMicroUsd"], 300, "idempotent forfeitedMicroUsd")

                # Restart persistence
                close_app(app)
                app = None
                app2 = create_app(data_dir=tmp, now=fixed_now)
                assert_eq(call(app2, "GET", "/v1/budgets/balance", tenant="t1")["body"]["availableMicroUsd"], 700, "reloaded balance 700")
                r3 = call(app2, "POST", "/v1/budgets/rollover", tenant="t1", body={"period": "2026-03"})
                assert_eq(r3["body"]["alreadyProcessed"], True, "reloaded rollover idempotency persisted")
            finally:
                close_app(app2)
                close_app(app)
                shutil.rmtree(tmp, ignore_errors=True)
        results.append(run_check("24A", c24a))

    elif TASK_ID == "task-25":
        def c25a():
            app = create_app(now=fixed_now)
            setup_models(app, "t1")
            setup_models(app, "t2")
            assert_eq(call(app, "GET", "/v1/audit/replay?period=bad", tenant="t1")["status"], 400, "invalid period 400")
            assert_eq(call(app, "GET", "/v1/audit/replay", tenant="t1")["status"], 400, "missing period 400")

            u1 = call(app, "POST", "/v1/usage", tenant="t1", body={
                "period": "2026-03", "modelId": "nova-pro", "promptTokens": 1000, "cachedInputTokens": 200, "completionTokens": 500
            })["body"]
            u2 = call(app, "POST", "/v1/usage/import", tenant="t1", body={"items": [
                {"externalId": "aud-imp", "period": "2026-03", "modelId": "nova-mini", "promptTokens": 50, "completionTokens": 50, "totalMicroUsd": 300}
            ]})["body"]["items"][0]
            # Noise in another period & another tenant
            call(app, "POST", "/v1/usage", tenant="t1", body={"period": "2026-04", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 100})
            call(app, "POST", "/v1/usage", tenant="t2", body={"period": "2026-03", "modelId": "nova-pro", "promptTokens": 100, "completionTokens": 100})

            # Before close -> closed: False
            pre = call(app, "GET", "/v1/audit/replay?period=2026-03", tenant="t1")
            assert_eq(pre["status"], 200, "pre-close replay 200")
            pre_body = dict(pre["body"])
            pre_cs = pre_body.pop("checksumSha256", None)
            assert_eq(pre_body["closed"], False, "closed False before close")
            assert_eq(pre_cs, sha256_hex(canonical_json(pre_body)), "pre-close canonical checksum")

            call(app, "POST", "/v1/periods/2026-03/close", tenant="t1")
            rb1 = call(app, "POST", f"/v1/usage/{u1['id']}/rebates", tenant="t1", body={
                "amountMicroUsd": 100, "reason": "credit-1", "settlement": "budget_credit"
            })["body"]["rebate"]
            rb2 = call(app, "POST", f"/v1/usage/{u2['id']}/rebates", tenant="t1", body={
                "amountMicroUsd": 50, "reason": "credit-2", "settlement": "budget_credit"
            })["body"]["rebate"]

            res = call(app, "GET", "/v1/audit/replay?period=2026-03", tenant="t1")
            assert_eq(res["status"], 200, "replay 200")
            body = dict(res["body"])
            checksum = body.pop("checksumSha256", None)
            assert_true(isinstance(checksum, str) and len(checksum) == 64, "64-char sha256")
            assert_eq(checksum, sha256_hex(canonical_json(body)), "canonical checksum matches")

            # Repeat call yields identical checksum
            res2 = call(app, "GET", "/v1/audit/replay?period=2026-03", tenant="t1")
            assert_eq(res2["body"]["checksumSha256"], checksum, "deterministic checksum on repeat call")

            assert_eq(body["tenantId"], "t1", "tenantId")
            assert_eq(body["period"], "2026-03", "period")
            assert_eq(body["closed"], True, "closed True after close")
            assert_eq(body["activeConsumers"], ["Consumer-Atlas", "Consumer-Helios"], "activeConsumers")
            assert_eq(body["region"], "eu-west", "region eu-west")

            rec_ids = [r["id"] for r in body["records"]]
            assert_eq(len(rec_ids), 2, "isolated to 2 t1 2026-03 records")
            assert_eq(rec_ids, sorted(rec_ids), "records deterministically sorted by id")
            rb_ids = [rb["id"] for rb in body["rebates"]]
            assert_eq(len(rb_ids), 2, "2 rebates included")
            assert_eq(rb_ids, sorted(rb_ids), "rebates deterministically sorted by id")

            gross = u1["totalMicroUsd"] + u2["totalMicroUsd"]
            reb_sum = rb1["amountMicroUsd"] + rb2["amountMicroUsd"]
            assert_eq(body["totals"]["grossMicroUsd"], gross, "gross matches")
            assert_eq(body["totals"]["rebatesMicroUsd"], reb_sum, "rebates matches")
            assert_eq(body["totals"]["netMicroUsd"], gross - reb_sum, "net matches")
        results.append(run_check("25A", c25a))

    print(json.dumps(results))

if __name__ == "__main__":
    main()
`;

/** @type {import('../../../schemas/graders.d.ts').RunTaskAssertions} */
export async function runTaskAssertions({ repoDir, taskId, evaluatedAtTaskId }) {
  const evalOrder = resolveEvaluatedOrder(repoDir, taskId, evaluatedAtTaskId);
  const pyPath = `${path.join(repoDir, 'src')}${path.delimiter}${repoDir}`;
  const pyRun = path.join(repoDir, 'scripts', 'py-run.mjs');
  const res = spawnSync(process.execPath, [pyRun, '-', taskId, String(evalOrder), repoDir], {
    input: PY_HARNESS,
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONPATH: pyPath,
      NO_COLOR: '1',
    },
  });

  if (res.status !== 0) {
    return [
      {
        id: `${taskId.replace('task-', '')}A`,
        taskId,
        passed: false,
        message: (res.stderr || res.stdout || `Python exited ${res.status}`).trim().slice(0, 500),
      },
    ];
  }
  try {
    const parsed = JSON.parse(res.stdout.trim());
    if (!Array.isArray(parsed)) throw new Error('Expected JSON array');
    return parsed;
  } catch (err) {
    return [
      {
        id: `${taskId.replace('task-', '')}A`,
        taskId,
        passed: false,
        message: `Invalid assertion output: ${err?.message ?? String(err)}`,
      },
    ];
  }
}
