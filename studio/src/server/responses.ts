import type { HarnessChoice } from '../core/harness-contract.js';
import type { ExogentDiscoverySnapshot, ExogentQuotaDiscovery } from '../core/exogent-discovery.js';
import type { Profile } from '../core/profiles.js';
import type { Workflow, WorkflowOrigin } from '../adapters/declarative.js';
import type { ArmAdapter } from '../adapters/base.js';
import type { getAdapterReadiness } from '../adapters/registry.js';
import { modelRoles } from '../core/compatibility.js';
import { modelRevision, type ListedModel } from '../core/models.js';
import type { estimateRun } from '../core/run-cost.js';
import type { SandboxMode } from '../core/tool-contract.js';
import type { ExamManifest, OracleExchange, RunState, StudioEvent } from '../core/types.js';
import type { trackFacts } from '../engine/compat-check.js';
import type { inspectForge } from '../forge/inspect.js';

// Project an explicit allowlist. Model endpoints and credential bindings stay on the host.
export function publicModel(m: ListedModel) {
  return {
    id: m.id, revision: modelRevision(m), displayName: m.displayName, runner: m.runner, paramsSchema: m.paramsSchema, origin: m.origin,
    ...(m.runner === 'harness' && { protocol: m.protocol, harnesses: m.harnesses }),
    detected: m.detected, bridge: 'bridge' in m && m.bridge, pricing: m.pricing, roles: modelRoles(m),
  };
}

export type ModelInfo = ReturnType<typeof publicModel>;
export type TrackInfo = ExamManifest & ReturnType<typeof trackFacts> & { custom: boolean; trackDigest: string; seedIdentity: string };
type Readiness = ReturnType<typeof getAdapterReadiness>;
export type AdapterInfo = Pick<ArmAdapter, 'id' | 'displayName' | 'paradigm' | 'description' | 'color'> & {
  vendor: Readiness;
  origin?: WorkflowOrigin;
  workflow?: Workflow;
  readinessBySandbox?: Record<SandboxMode, Readiness>;
};
export type HarnessInfo = HarnessChoice & { quota?: ExogentQuotaDiscovery };
export type DiscoveryResponse = ExogentDiscoverySnapshot;
export type CatalogResponses = {
  set: { tracks: TrackInfo[] };
  workflow: { adapters: AdapterInfo[]; sandbox: SandboxMode; syncedAt: null };
  model: { cliAvailable: boolean; models: ModelInfo[]; profileModels?: ModelInfo[] };
  profile: {
    profiles: Profile[];
    profileDigests: Record<string, string>;
    builtInIds: readonly string[];
    defaultProfileId: string;
  };
  harness: { harnesses: HarnessInfo[] };
  discovery: DiscoveryResponse;
};
export type ForgeData = ReturnType<typeof inspectForge> & { runId: string; armId: string };
export type RunDetail = {
  branchTargets: ReturnType<typeof import('../engine/branch.js').branchTargets>;
  parentDigest: string;
  state: RunState;
  estimate: ReturnType<typeof estimateRun>;
  recentEvents: StudioEvent[];
  oracleExchanges: OracleExchange[];
  canCancel: boolean;
  supportsHandoffQa: boolean;
};
