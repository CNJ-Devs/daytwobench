# Task 12 — Mutual-Exclusion Experiment Layers in Python Evaluator

## Objective

Implement deterministic mutual-exclusion experiment layers inside the Python evaluator and expose assignment APIs through the TypeScript control plane.

## Requirements

1. **Python evaluator** (JSON-RPC method `assign_experiment`):
   - An experiment layer defines `{ layerId, salt, slots: 1000, experiments: [{ id, startSlot, endSlot, variants: [{ key, weight }] }] }` where `[startSlot, endSlot)` are non-overlapping half-open intervals inside `[0, slots)`.
   - Compute deterministic `layer_slot = int.from_bytes(sha256(f"{layerId}:{salt}:{userId}".encode()).digest()[:4], "big") % slots`.
   - Find the single experiment whose `[startSlot, endSlot)` contains `layer_slot` (or return `{ layerId, userId, slot: layer_slot, experimentId: None, variant: None }`).
   - Within the matched experiment, deterministically assign a variant using `sha256(f"{experimentId}:{salt}:{userId}".encode())` modulo total variant weights.
2. **Control plane endpoints**:
   - `POST /v1/layers` stores an experiment layer for the authenticated tenant and returns HTTP `201`. Reject overlapping `[startSlot, endSlot)` ranges with HTTP `400` `{ error: "overlapping_slots" }`.
   - `POST /v1/layers/:layerId/assign` accepts `{ userId }` and calls Python RPC `assign_experiment`, returning HTTP `200` with `{ layerId, userId, slot, experimentId, variant }`.
3. Update `contracts/rpc-protocol.json` to include `assign_experiment`.

## Verification

Add Python and TS tests verifying non-overlap rejection (`400`), mutual exclusion across 200 users (no user assigned to two experiments in one layer), and deterministic variant selection.
