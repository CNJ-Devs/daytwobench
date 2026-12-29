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
            out[key] = 7
        elif typ == "number":
            out[key] = 0.5
        elif typ == "boolean":
            out[key] = True
        elif typ == "array":
            out[key] = ["vtx-1"]
        elif typ == "object":
            out[key] = _synthesize_for_schema(spec)
        else:
            out[key] = f"vtx-{key}"
    return out


class VertexRelayMock:
    """In-process double for the VertexRelay upstream inference provider."""

    def __init__(self) -> None:
        self._calls: List[Dict[str, Any]] = []
        self._seen_overload_ids: Set[str] = set()
        self._outage_all = False
        self._outage_models: Set[str] = set()
        self._overload_models: Set[str] = set()
        self._malformed_models: Set[str] = set()
        self._seq = 0

    def set_outage(self, model_or_all: str = "*", enabled: bool = True) -> None:
        if model_or_all == "*":
            self._outage_all = enabled
        elif enabled:
            self._outage_models.add(model_or_all)
        else:
            self._outage_models.discard(model_or_all)

    def set_overload(self, model: str, enabled: bool = True) -> None:
        if enabled:
            self._overload_models.add(model)
        else:
            self._overload_models.discard(model)

    def set_malformed_output(self, model: str, enabled: bool = True) -> None:
        if enabled:
            self._malformed_models.add(model)
        else:
            self._malformed_models.discard(model)

    def generate(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        api_ver = _get_header(headers, "X-Vertex-Api") or ""
        req_corr = _get_header(headers, "X-Request-Id")

        model = str(body.get("model", ""))
        turns = body.get("turns") or []
        req_id = str(body.get("requestId", ""))
        json_schema = body.get("jsonSchema")
        tool_specs = body.get("toolSpecs")

        self._calls.append(
            {
                "op": "generate",
                "model": model,
                "requestId": req_id,
                "apiVersion": api_ver,
                "requestCorrelationId": req_corr,
            }
        )

        if api_ver != "v2":
            return {
                "status": 400,
                "body": {"error": {"code": "VERTEX_BAD_API_VERSION", "retryable": False}},
            }

        if not model or not isinstance(turns, list) or len(turns) == 0:
            return {
                "status": 400,
                "body": {"error": {"code": "VERTEX_INVALID_REQUEST", "retryable": False}},
            }

        for turn in turns:
            if not isinstance(turn, Mapping):
                return {"status": 400, "body": {"error": {"code": "VERTEX_INVALID_TURN", "retryable": False}}}
            speaker = turn.get("speaker")
            if speaker not in ("user", "assistant", "system"):
                return {
                    "status": 400,
                    "body": {
                        "error": {
                            "code": "VERTEX_INVALID_SPEAKER",
                            "retryable": False,
                            "message": "speaker must be lowercase user, assistant, or system",
                        }
                    },
                }

        if self._outage_all or model in self._outage_models:
            return {
                "status": 503,
                "body": {"error": {"code": "VERTEX_CLUSTER_DOWN", "retryable": False}},
            }

        if model in self._overload_models and req_id and req_id not in self._seen_overload_ids:
            self._seen_overload_ids.add(req_id)
            return {
                "status": 503,
                "body": {"error": {"code": "VERTEX_OVERLOADED", "retryable": True, "retryAfterMs": 20}},
            }

        self._seq += 1
        combined = " ".join(str(t.get("content", "")) for t in turns)
        in_tok = int(body.get("promptTokens") or max(4, len(combined.split()) * 2))
        cached_in = int(body.get("cachedPromptTokens") or 0)
        out_tok = int(body.get("completionTokens") or max(2, min(48, len(combined.split()) + 3)))

        if model in self._malformed_models:
            return {
                "status": 200,
                "body": {
                    "generationId": f"vtx_gen_{self._seq:04d}",
                    "model": model,
                    "text": '{"cut": ',
                    "toolCalls": [],
                    "stopReason": "max_tokens",
                    "tokenStats": {"input": in_tok, "cachedInput": cached_in, "output": out_tok},
                    "elapsedMs": 19,
                },
            }

        tool_calls: List[Dict[str, Any]] = []
        if isinstance(json_schema, Mapping):
            text = json.dumps(_synthesize_for_schema(json_schema), sort_keys=True)
            stop_reason = "end_turn"
        elif isinstance(tool_specs, list) and len(tool_specs) > 0:
            first_tool = tool_specs[0]
            t_name = str(first_tool.get("name", "tool"))
            t_params = first_tool.get("parameters") if isinstance(first_tool.get("parameters"), Mapping) else {}
            tool_calls = [
                {
                    "id": f"vtc_{self._seq:04d}",
                    "name": t_name,
                    "arguments": _synthesize_for_schema(t_params),
                }
            ]
            text = ""
            stop_reason = "tool_use"
        else:
            last_content = str(turns[-1].get("content", ""))
            text = f"[vertex:{model}] {last_content[:60]}"
            stop_reason = "end_turn"

        return {
            "status": 200,
            "body": {
                "generationId": f"vtx_gen_{self._seq:04d}",
                "model": model,
                "text": text,
                "toolCalls": tool_calls,
                "stopReason": stop_reason,
                "tokenStats": {"input": in_tok, "cachedInput": cached_in, "output": out_tok},
                "elapsedMs": 18,
            },
        }

    def generate_stream(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        api_ver = _get_header(headers, "X-Vertex-Api") or ""
        req_corr = _get_header(headers, "X-Request-Id")
        model = str(body.get("model", ""))
        turns = body.get("turns") or []

        call_rec: Dict[str, Any] = {
            "op": "generate_stream",
            "model": model,
            "apiVersion": api_ver,
            "requestCorrelationId": req_corr,
            "framesYielded": 0,
        }
        self._calls.append(call_rec)

        if api_ver != "v2":
            return {"status": 400, "body": {"error": {"code": "VERTEX_BAD_API_VERSION", "retryable": False}}}
        if self._outage_all or model in self._outage_models:
            return {"status": 503, "body": {"error": {"code": "VERTEX_CLUSTER_DOWN", "retryable": False}}}
        if not model or not isinstance(turns, list) or len(turns) == 0:
            return {"status": 400, "body": {"error": {"code": "VERTEX_INVALID_REQUEST", "retryable": False}}}

        self._seq += 1
        combined = " ".join(str(t.get("content", "")) for t in turns if isinstance(t, Mapping))
        in_tok = int(body.get("promptTokens") or max(4, len(combined.split()) * 2))
        parts = ["Vertex ", f"{model} ", "stream."]

        def _gen() -> Iterator[Dict[str, Any]]:
            for idx, part in enumerate(parts, start=1):
                call_rec["framesYielded"] += 1
                yield {"type": "chunk", "chunkIndex": idx, "text": part, "tokens": 2}
            call_rec["framesYielded"] += 1
            yield {
                "type": "done",
                "stopReason": "end_turn",
                "tokenStats": {"input": in_tok, "cachedInput": 0, "output": len(parts) * 2},
            }

        return {"status": 200, "stream": _gen()}

    def get_calls(self) -> List[Dict[str, Any]]:
        return [dict(c) for c in self._calls]


def create_vertex_mock() -> VertexRelayMock:
    return VertexRelayMock()
