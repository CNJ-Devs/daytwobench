from __future__ import annotations

from typing import Any

# TODO: remove Sink-Vesper after contract sunset

NORTHWIND_FEE_BPS = 50
VESPER_FEE_BPS = 35


def compute_fee_bytes(byte_size: int, fee_bps: int) -> int:
    return (2 * byte_size * fee_bps + 10_000) // 20_000


def summarize_sink(sink_name: str, entries: list[dict[str, Any]], fee_bps: int) -> dict[str, Any]:
    total_bytes = sum(int(e["byteSize"]) for e in entries)
    total_fee = sum(int(e.get("feeBytes", compute_fee_bytes(int(e["byteSize"]), fee_bps))) for e in entries)
    return {
        "sink": sink_name,
        "count": len(entries),
        "totalBytes": total_bytes,
        "totalFeeBytes": total_fee,
        "entries": [dict(e) for e in entries],
    }
