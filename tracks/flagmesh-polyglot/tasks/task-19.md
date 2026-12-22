# Task 19 — Python Evaluator Worker Crash Recovery and Diagnostics

## Objective

Make FlagMesh's stdio JSON-RPC connection to the Python evaluator resilient to unexpected worker crashes (such as `SIGKILL`), expose live worker lifecycle diagnostics, and enforce a bounded crash-loop restart limit.

## Requirements

1. **Direct Python evaluator process lifecycle (keep locked scripts/mocks untouched)**:
   - Do **not** modify `scripts/py-run.mjs` or any other locked script/mock file.
   - Spawn the Python `>= 3.10` evaluator worker process directly (honoring `DAYTWOBENCH_PYTHON` when set, without writing bytecode caches into the repository) so the tracked `workerPid` is the live OS PID of the actual Python evaluator process rather than an intermediate wrapper process.
   - Ensure unexpected worker termination cannot leave stale pending state, hung in-flight requests, or unhandled stream errors across worker respawns.

2. **In-flight failure handling & automatic respawn**:
   - When the active Python worker exits unexpectedly, reject all in-flight RPC calls promptly (do not hang) with a typed restarting error.
   - Across all control-plane endpoints that invoke the evaluator (`POST /v1/evaluate`, `POST /v1/evaluate/batch`, `POST /v1/layers/:id/assign`, and any future evaluator-backed endpoints), map restarting errors to HTTP `503` `{ error: "evaluator_restarting" }` without charging tenant evaluation quota.
   - Unexpected worker crashes (`evaluator_restarting`) and crash-loop exhaustion (`evaluator_unavailable`) must **not** be masked by cached degraded fallback variations — reserve cached degraded fallback responses for the explicit `forceWorkerDown()` degraded-mode path.
   - Automatically respawn a fresh Python evaluator worker (either proactively on unexpected exit or on the next RPC call) promptly without long artificial backoff delays so subsequent evaluation requests succeed with HTTP `200`.

3. **Worker diagnostics**:
   - Extend `GET /v1/diagnostics` with:
     - `workerPid`: active Python evaluator OS PID (`number`), or `null` if no worker is running / unavailable.
     - `workerRestarts`: integer count of automatic worker restarts performed since app creation (`0` initially).

4. **Bounded crash-loop protection**:
   - Accept optional `maxWorkerRestarts?: number` in `CreateAppOptions` (default `5`).
   - Count unexpected worker restarts within a sliding window (e.g., 60 seconds). Once `maxWorkerRestarts` restarts have already been consumed and the worker exits unexpectedly again, stop respawning, report `workerPid: null` in `GET /v1/diagnostics`, and fail RPC-backed endpoints with HTTP `503` `{ error: "evaluator_unavailable" }` without charging quota.
   - Keep clean shutdown (`app.close()`) working without triggering automatic respawn or unhandled errors.
   - Briefly document the worker supervision trade-offs, crash-loop bounds, and how crash handling differs from explicit degraded-mode evaluation in the repository.

## Verification

Add TS tests exercising real `SIGKILL` against the reported `workerPid` (confirming the OS PID dies, in-flight requests settle cleanly without hanging or charging quota, a replacement worker spawns with an incremented `workerRestarts`, and exceeding `maxWorkerRestarts` transitions cleanly to `workerPid: null` and `503 { error: "evaluator_unavailable" }`).
