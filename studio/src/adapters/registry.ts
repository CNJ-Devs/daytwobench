import { sha256Pattern } from '../core/patterns.js';
import path from 'node:path';
import type { ArmAdapter } from './base.js';
import { isWorkflowAdapter, loadWorkflow, type WorkflowAdapter } from './declarative.js';
import { inspectRuntime, readiness, runtimeReadiness } from '../core/workflow-runtime.js';
import { missingWorkflow, type RuntimeStatus, type SandboxMode } from '../core/tool-contract.js';
import type { ArmId } from '../core/types.js';
import { agentDefaultAdapter } from './agent-default.js';

export const ADAPTER_LIST: ArmAdapter[] = [agentDefaultAdapter];
const builtIn = (id: ArmId) => ADAPTER_LIST.find(adapter => adapter.id === id);

export function getAdapter(id: ArmId, extensions: WorkflowAdapter[] = []): ArmAdapter {
  const found = builtIn(id) ?? extensions.find(a => a.id === id);
  if (!found) throw new AdapterUnavailableError(id);
  return found;
}

export function runAdapter(id: string, dir: string, pins?: Record<string, string>): ArmAdapter {
  const baseline = builtIn(id);
  if (baseline) return baseline;
  const pin = pins && Object.hasOwn(pins, id) && pins[id];
  if (!pin || !sha256Pattern.test(pin)) throw new AdapterUnavailableError(id);
  try {
    const a = loadWorkflow(path.join(dir, 'workflows', id), 'snapshot', pin);
    if (a.getMetadata().ready) return a;
  } catch { /* Never substitute a current package for a broken snapshot. */ }
  throw new AdapterUnavailableError(id, 'The pinned workflow snapshot is missing or has changed.');
}

export function getAdapterReadiness(studioRoot: string, adapter: ArmAdapter, mode: SandboxMode = 'seatbelt'):
  RuntimeStatus & { version: string; digest: string | null; digestMatched: boolean | null } {
  const meta = adapter.getMetadata();
  if (isWorkflowAdapter(adapter)) {
    let ready = false;
    try {
      const checks = adapter.verifyIntegrity({ studioRoot, runDir: '', armDir: '', repoDir: '' });
      ready = meta.ready && checks[0]?.actualSha256 === meta.digest && checks.every(check => check.matched);
    } catch { /* Fail closed if the source changes after discovery. */ }
    const runtime = adapter.workflow.runtime;
    const status = ready ? runtimeReadiness(studioRoot, runtime, mode) : readiness('integrity');
    return { ...meta, ...status, digestMatched: ready };
  }
  return { ...meta, ...readiness(), digestMatched: null };
}

// Probe only verified packages, only through the network-denied OS sandbox.
// The synchronous integrity check is repeated before committing a new run.
export async function checkAdapterReadiness(root: string, adapter: ArmAdapter,
  mode: SandboxMode = 'seatbelt', force = false, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const before = getAdapterReadiness(root, adapter, mode);
  if (!before.digestMatched || !isWorkflowAdapter(adapter)) return before;
  const runtime = adapter.workflow.runtime;
  if (!runtime?.readinessChecks?.length) return before;
  await inspectRuntime(root, runtime, mode, force, signal);
  return getAdapterReadiness(root, adapter, mode);
}

export async function checkWorkflowTools(root: string, adapters: ArmAdapter[], mode: SandboxMode, force = true, signal?: AbortSignal) {
  // Skip built-ins and instruction-only packages without running any process.
  for (const adapter of adapters) {
    if (!isWorkflowAdapter(adapter) || !adapter.workflow.runtime) continue;
    const status = await checkAdapterReadiness(root, adapter, mode, force, signal);
    if (!status.ready) throw new AdapterUnavailableError(adapter.id, status.reason);
  }
}

export class AdapterUnavailableError extends Error {
  constructor(public armId: ArmId, public reason?: string | null) {
    super(`Workflow "${armId}" is unavailable. ${reason || missingWorkflow}`);
    this.name = 'AdapterUnavailableError';
  }
}

export function requireReadyAdapters(studioRoot: string, ids: ArmId[], lookup: (id: ArmId) => ArmAdapter,
  mode: SandboxMode = 'seatbelt') {
  return ids.map(id => {
    const adapter = lookup(id);
    const status = getAdapterReadiness(studioRoot, adapter, mode);
    if (!status.ready) throw new AdapterUnavailableError(id, status.reasonCode === 'integrity' ? null : status.reason);
    return adapter;
  });
}
