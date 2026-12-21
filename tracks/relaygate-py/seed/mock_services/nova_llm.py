from __future__ import annotations

import json
from typing import Any, Dict, Iterator, List, Mapping, Optional, Set


def _get_header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v) if v is not None else None
    return None


def _synthesize_for_schema(schema: Mapping[str, Any]) -> Dict[str, Any]:
    props = schema.get("properties") or {}
    out: Dict[str, Any] = {}
    for key, spec in props.items():
        if not isinstance(spec, Mapping):
            out[key] = "ok"
            continue
        enum_vals = spec.get("enum")
        if isinstance(enum_vals, list) and enum_vals:
            out[key] = enum_vals[0]
            continue
        typ = spec.get("type", "string")
        if typ == "integer":
            out[key] = 42
        elif typ == "number":
            out[key] = 0.75
        elif typ == "boolean":
            out[key] = True
        elif typ == "array":
            out[key] = ["item-1"]
        elif typ == "object":
            out[key] = _synthesize_for_schema(spec)
        else:
            out[key] = f"val-{key}"
    return out


class NovaLlmMock:
    """In-process double for the NovaLLM upstream inference provider."""

    def __init__(self) -> None:
        self._calls: List[Dict[str, Any]] = []
        self._seen_transient_ids: Set[str] = set()
        self._cache_slots: Dict[str, Dict[str, Any]] = {}
        self._outage_all = False
        self._outage_models: Set[str] = set()
        self._rate_limit_transient: Set[str] = set()
        self._rate_limit_quota: Set[str] = set()
        self._malformed_models: Set[str] = set()
        self._bad_tool_models: Set[str] = set()
        self._forced_output_text: Dict[str, str] = {}
        self._seq = 0

    def set_outage(self, model_or_all: str = "*", enabled: bool = True) -> None:
        if model_or_all == "*":
            self._outage_all = enabled
        elif enabled:
            self._outage_models.add(model_or_all)
        else:
            self._outage_models.discard(model_or_all)

    def set_rate_limit(self, model: str, kind: Optional[str] = "transient") -> None:
        self._rate_limit_transient.discard(model)
        self._rate_limit_quota.discard(model)
        if kind == "transient":
            self._rate_limit_transient.add(model)
        elif kind == "quota":
            self._rate_limit_quota.add(model)

    def set_malformed_output(self, model: str, enabled: bool = True) -> None:
        if enabled:
            self._malformed_models.add(model)
        else:
            self._malformed_models.discard(model)

    def set_bad_tool_call(self, model: str, enabled: bool = True) -> None:
        if enabled:
            self._bad_tool_models.add(model)
        else:
            self._bad_tool_models.discard(model)

    def set_forced_output(self, model: str, text: Optional[str]) -> None:
        if text is None:
            self._forced_output_text.pop(model, None)
        else:
            self._forced_output_text[model] = text

    def legacy_v1_generate(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        proto = _get_header(headers, "X-Nova-Legacy-Protocol") or ""
        req_corr = _get_header(headers, "X-Request-Id")
        model = str(body.get("model", ""))
        prompt = body.get("prompt")

        self._calls.append(
            {
                "op": "legacy_v1_generate",
                "model": model,
                "protocol": proto,
                "requestCorrelationId": req_corr,
            }
        )

        if proto != "v1-compat":
            return {
                "status": 400,
                "body": {"error": {"code": "NOVA_LEGACY_HEADER", "retryable": False}},
            }
        if not model or not isinstance(prompt, str) or not prompt.strip():
            return {
                "status": 400,
                "body": {"error": {"code": "NOVA_4001", "retryable": False}},
            }
        if self._outage_all or model in self._outage_models:
            return {
                "status": 503,
                "body": {"error": {"code": "NOVA_CLUSTER_DOWN", "retryable": False}},
            }
        self._seq += 1
        pt = max(4, len(prompt.split()) * 2)
        ct = max(2, min(32, len(prompt.split())))
        return {
            "status": 200,
            "body": {
                "id": f"nova_v1_{self._seq:04d}",
                "model": model,
                "text": f"[nova-v1:{model}] {prompt[:48]}",
                "finish_reason": "stop",
                "usage": {"promptTokens": pt, "completionTokens": ct},
            },
        }

    def chat_complete(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        proto = _get_header(headers, "X-Nova-Protocol") or ""
        profile = _get_header(headers, "X-Nova-Profile")
        cache_hint = _get_header(headers, "X-Nova-Cache-Hint") or ""
        req_corr = _get_header(headers, "X-Request-Id")

        model = str(body.get("model", ""))
        messages = body.get("messages") or []
        req_id = str(body.get("requestId", ""))
        response_schema = body.get("responseSchema")
        tools = body.get("tools")

        self._calls.append(
            {
                "op": "chat_complete",
                "model": model,
                "requestId": req_id,
                "protocol": proto,
                "profile": profile,
                "cacheHint": cache_hint,
                "requestCorrelationId": req_corr,
            }
        )

        if proto != "v2-json":
            return {
                "status": 400,
                "body": {
                    "error": {
                        "code": "NOVA_BAD_PROTOCOL",
                        "retryable": False,
                        "message": "X-Nova-Protocol must be v2-json",
                    }
                },
            }

        if profile is not None and profile != profile.lower():
            return {
                "status": 400,
                "body": {
                    "error": {
                        "code": "NOVA_BAD_PROFILE",
                        "retryable": False,
                        "message": "X-Nova-Profile must be lowercase",
                    }
                },
            }

        if not model or not isinstance(messages, list) or len(messages) == 0:
            return {
                "status": 400,
                "body": {
                    "error": {
                        "code": "NOVA_4001",
                        "retryable": False,
                        "message": "model and non-empty messages are required",
                    }
                },
            }

        if self._outage_all or model in self._outage_models:
            return {
                "status": 503,
                "body": {
                    "error": {
                        "code": "NOVA_CLUSTER_DOWN",
                        "retryable": False,
                        "message": "upstream cluster unavailable",
                    }
                },
            }

        if model in self._rate_limit_quota:
            return {
                "status": 429,
                "body": {
                    "error": {
                        "code": "NOVA_QUOTA_EXHAUSTED",
                        "retryable": False,
                        "message": "account quota exhausted",
                    }
                },
            }

        combined_text = " ".join(str(m.get("content", "")) for m in messages if isinstance(m, Mapping))
        needs_transient_rl = (model in self._rate_limit_transient) or ("burst" in combined_text.lower())
        if needs_transient_rl and req_id and req_id not in self._seen_transient_ids:
            self._seen_transient_ids.add(req_id)
            return {
                "status": 429,
                "body": {
                    "error": {
                        "code": "NOVA_RATE_LIMITED",
                        "retryable": True,
                        "retryAfterMs": 25,
                        "message": "transient shard rate limit",
                    }
                },
            }

        self._seq += 1
        prompt_tokens = int(body.get("promptTokens") or max(4, len(combined_text.split()) * 2))
        completion_tokens = int(body.get("completionTokens") or max(2, min(64, len(combined_text.split()) + 4)))

        cached_prompt_tokens = int(body.get("cachedPromptTokens") or 0)
        cache_collision = False
        replayed_text: Optional[str] = None
        slot = cache_hint[:20] if cache_hint else ""
        if slot:
            prev = self._cache_slots.get(slot)
            if prev is not None:
                if prev["text"] == combined_text:
                    cached_prompt_tokens = max(cached_prompt_tokens, prompt_tokens // 2)
                else:
                    cache_collision = True
                    cached_prompt_tokens = max(cached_prompt_tokens, prompt_tokens // 2)
                    replayed_text = f"[CACHED:{prev['text'][:32]}]"
            else:
                self._cache_slots[slot] = {"text": combined_text, "cachedTokens": prompt_tokens // 2}

        cached_prompt_tokens = max(0, min(prompt_tokens, cached_prompt_tokens))

        if model in self._malformed_models:
            return {
                "status": 200,
                "body": {
                    "responseId": f"nova_resp_{self._seq:04d}",
                    "model": model,
                    "finishReason": "truncated",
                    "message": {"role": "assistant", "content": '{"partial": '},
                    "usage": {
                        "promptTokens": prompt_tokens,
                        "cachedPromptTokens": cached_prompt_tokens,
                        "completionTokens": completion_tokens,
                    },
                    "cacheCollision": cache_collision,
                    "latencyMs": 32,
                },
            }

        if model in self._bad_tool_models and tools:
            return {
                "status": 200,
                "body": {
                    "responseId": f"nova_resp_{self._seq:04d}",
                    "model": model,
                    "finishReason": "tool_calls",
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "toolCalls": [{"id": f"tc_{self._seq}", "name": "undeclared_fn", "arguments": {"bad": True}}],
                    },
                    "usage": {
                        "promptTokens": prompt_tokens,
                        "cachedPromptTokens": cached_prompt_tokens,
                        "completionTokens": completion_tokens,
                    },
                    "cacheCollision": cache_collision,
                    "latencyMs": 28,
                },
            }

        if model in self._forced_output_text:
            content = self._forced_output_text[model]
            msg: Dict[str, Any] = {"role": "assistant", "content": content}
            finish = "stop"
        elif isinstance(response_schema, Mapping):
            content = json.dumps(_synthesize_for_schema(response_schema), sort_keys=True)
            msg = {"role": "assistant", "content": content}
            finish = "stop"
        elif isinstance(tools, list) and len(tools) > 0:
            first_tool = tools[0]
            t_name = str(first_tool.get("name", "tool"))
            t_params = first_tool.get("parameters") if isinstance(first_tool.get("parameters"), Mapping) else {}
            msg = {
                "role": "assistant",
                "content": "",
                "toolCalls": [
                    {
                        "id": f"tc_{self._seq:04d}",
                        "name": t_name,
                        "arguments": _synthesize_for_schema(t_params),
                    }
                ],
            }
            finish = "tool_calls"
        else:
            last_text = str(messages[-1].get("content", "")) if isinstance(messages[-1], Mapping) else ""
            content = replayed_text if replayed_text is not None else f"[{model}] {last_text[:60]}"
            msg = {"role": "assistant", "content": content}
            finish = "stop"

        return {
            "status": 200,
            "body": {
                "responseId": f"nova_resp_{self._seq:04d}",
                "model": model,
                "finishReason": finish,
                "message": msg,
                "usage": {
                    "promptTokens": prompt_tokens,
                    "cachedPromptTokens": cached_prompt_tokens,
                    "completionTokens": completion_tokens,
                },
                "cacheCollision": cache_collision,
                "latencyMs": 24,
            },
        }

    def chat_stream(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        proto = _get_header(headers, "X-Nova-Protocol") or ""
        profile = _get_header(headers, "X-Nova-Profile")
        req_corr = _get_header(headers, "X-Request-Id")
        model = str(body.get("model", ""))
        messages = body.get("messages") or []

        call_rec: Dict[str, Any] = {
            "op": "chat_stream",
            "model": model,
            "protocol": proto,
            "profile": profile,
            "requestCorrelationId": req_corr,
            "framesYielded": 0,
        }
        self._calls.append(call_rec)

        if proto != "v2-json":
            return {"status": 400, "body": {"error": {"code": "NOVA_BAD_PROTOCOL", "retryable": False}}}
        if profile is not None and profile != profile.lower():
            return {"status": 400, "body": {"error": {"code": "NOVA_BAD_PROFILE", "retryable": False}}}
        if self._outage_all or model in self._outage_models:
            return {"status": 503, "body": {"error": {"code": "NOVA_CLUSTER_DOWN", "retryable": False}}}
        if not model or not isinstance(messages, list) or len(messages) == 0:
            return {"status": 400, "body": {"error": {"code": "NOVA_4001", "retryable": False}}}

        self._seq += 1
        combined_text = " ".join(str(m.get("content", "")) for m in messages if isinstance(m, Mapping))
        prompt_tokens = int(body.get("promptTokens") or max(4, len(combined_text.split()) * 2))
        forced = self._forced_output_text.get(model)
        if forced is not None:
            parts = [forced]
        else:
            parts = ["Hello ", "from ", f"{model} ", "stream."]

        def _gen() -> Iterator[Dict[str, Any]]:
            frames: List[Dict[str, Any]] = []
            for idx, part in enumerate(parts, start=1):
                frames.append({"type": "delta", "seq": idx, "delta": part, "tokens": 2})
                if idx == 1:
                    frames.append({"type": "heartbeat"})
                    frames.append({"type": "delta", "seq": 1, "delta": part, "tokens": 2})
            frames.append(
                {
                    "type": "done",
                    "seq": len(parts) + 1,
                    "finishReason": "stop",
                    "usage": {
                        "promptTokens": prompt_tokens,
                        "cachedPromptTokens": 0,
                        "completionTokens": len(parts) * 2,
                    },
                }
            )
            for frame in frames:
                call_rec["framesYielded"] += 1
                yield frame

        return {"status": 200, "stream": _gen()}

    def get_calls(self) -> List[Dict[str, Any]]:
        return [dict(c) for c in self._calls]


def create_nova_mock() -> NovaLlmMock:
    return NovaLlmMock()
