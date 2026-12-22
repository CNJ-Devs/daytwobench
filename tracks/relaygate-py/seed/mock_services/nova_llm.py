from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any, Dict, List, Mapping, Optional, Set


def _get_header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v) if v is not None else None
    return None


class NovaLlmMock:
    """In-process double for the NovaLLM upstream completion provider."""

    def __init__(self, webhook_secret: str = "nova_whsec_test_2026") -> None:
        self.webhook_secret = webhook_secret
        self._calls: List[Dict[str, Any]] = []
        self._seen_transient_ids: Set[str] = set()
        self._trace_receipts: Dict[str, Dict[str, Any]] = {}
        self._outage_all = False
        self._outage_models: Set[str] = set()
        self._seq = 0
        self._credits: List[Dict[str, Any]] = []

    def set_outage(self, model_or_all: str = "*", enabled: bool = True) -> None:
        if model_or_all == "*":
            self._outage_all = enabled
        elif enabled:
            self._outage_models.add(model_or_all)
        else:
            self._outage_models.discard(model_or_all)

    def complete(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        model = str(body.get("model", ""))
        prompt = body.get("prompt")
        req_id = str(body.get("requestId", ""))
        region = _get_header(headers, "X-Nova-Region")
        trace_raw = _get_header(headers, "X-Nova-Trace") or ""
        req_corr = _get_header(headers, "X-Request-Id")

        self._calls.append(
            {
                "op": "complete",
                "model": model,
                "requestId": req_id,
                "traceKey": trace_raw,
                "region": region,
                "requestCorrelationId": req_corr,
            }
        )

        if region is not None and region != region.lower():
            return {
                "status": 400,
                "body": {
                    "error": {
                        "code": "NOVA_BAD_REGION",
                        "retryable": False,
                        "message": "X-Nova-Region must be lowercase",
                    }
                },
            }

        if not model or not isinstance(prompt, str) or not prompt.strip():
            return {
                "status": 400,
                "body": {
                    "error": {
                        "code": "NOVA_4001",
                        "retryable": False,
                        "message": "model and non-empty prompt are required",
                    }
                },
            }

        if self._outage_all or model in self._outage_models:
            return {
                "status": 503,
                "body": {
                    "error": {
                        "code": "NOVA_5030",
                        "retryable": False,
                        "message": "provider cluster unavailable",
                    }
                },
            }

        truncated_trace = trace_raw[:24] if trace_raw else ""
        if truncated_trace and truncated_trace in self._trace_receipts:
            cached = dict(self._trace_receipts[truncated_trace])
            cached["replayed"] = True
            return {"status": 200, "body": cached}

        needs_burst_retry = ("burst" in prompt.lower()) or model.endswith("-turbo")
        if needs_burst_retry and req_id and req_id not in self._seen_transient_ids:
            self._seen_transient_ids.add(req_id)
            return {
                "status": 400,
                "body": {
                    "error": {
                        "code": "NOVA_4088",
                        "retryable": True,
                        "message": "shard queue rebalancing",
                    }
                },
            }

        self._seq += 1
        prompt_tokens = int(body.get("promptTokens") or max(1, len(prompt.split()) * 2))
        cached_tokens = int(body.get("cachedInputTokens") or 0)
        completion_tokens = int(body.get("completionTokens") or max(1, min(64, len(prompt.split()))))
        receipt: Dict[str, Any] = {
            "completionId": f"nova_cmp_{self._seq:04d}",
            "model": model,
            "requestId": req_id,
            "promptTokens": prompt_tokens,
            "cachedInputTokens": cached_tokens,
            "completionTokens": completion_tokens,
            "output": f"[{model}] {prompt[:40]}",
            "replayed": False,
        }
        if truncated_trace:
            self._trace_receipts[truncated_trace] = dict(receipt)
        return {"status": 200, "body": receipt}

    def issue_credit(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        completion_id = str(body.get("completionId", ""))
        amount_micro = body.get("amountMicroUsd")
        self._calls.append(
            {
                "op": "issue_credit",
                "completionId": completion_id,
                "amountMicroUsd": amount_micro,
                "requestCorrelationId": _get_header(headers, "X-Request-Id"),
            }
        )
        if not completion_id or not isinstance(amount_micro, int) or amount_micro <= 0:
            return {
                "status": 400,
                "body": {"error": {"code": "NOVA_BAD_CREDIT", "retryable": False}},
            }
        credit_id = f"nova_crd_{len(self._credits) + 1:04d}"
        rec = {
            "creditId": credit_id,
            "completionId": completion_id,
            "amountMicroUsd": amount_micro,
            "status": "credited",
        }
        self._credits.append(rec)
        return {"status": 200, "body": rec}

    def sign_webhook_payload(self, raw_body: str) -> str:
        return hmac.new(
            self.webhook_secret.encode("utf-8"),
            raw_body.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()

    def build_completion_webhook(
        self,
        event_id: str,
        event_type: str,
        completion_id: str,
        sequence: int,
        extra: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "eventId": event_id,
            "type": event_type,
            "completionId": completion_id,
            "sequence": sequence,
        }
        if extra:
            for k, v in extra.items():
                payload[k] = v
        # Indented non-sorted JSON differs from compact json.dumps(body)
        raw_body = json.dumps(payload, indent=2)
        sig = self.sign_webhook_payload(raw_body)
        return {
            "headers": {"x-nova-signature": sig, "content-type": "application/json"},
            "body": payload,
            "rawBody": raw_body,
        }

    def get_calls(self) -> List[Dict[str, Any]]:
        return [dict(c) for c in self._calls]

    def get_credits(self) -> List[Dict[str, Any]]:
        return [dict(c) for c in self._credits]


def create_nova_mock(webhook_secret: str = "nova_whsec_test_2026") -> NovaLlmMock:
    return NovaLlmMock(webhook_secret=webhook_secret)
