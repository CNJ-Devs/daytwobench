import type { HarnessIdentity } from './harness-contract.js';
export const tiers = ['official_unmodified', 'official_benchmark_custom_contender', 'custom_or_modified'] as const;
export type Trust = typeof tiers[number];
export type Engine = { engineDigest: string; releaseId: string; version: string };
export type Fingerprint = { id: string; sha256: string; snapshotMissing?: true; forkedFrom?: { id: string; officialDigest: string } };
export interface OfficialRegistry extends Engine {
  schemaVersion: 1;
  workflows: Record<string, string>;
  profiles: Record<string, string>;
  tracks: Record<string, string>;
}
export type CommitMap = Record<string, {
  seedCommit: string | null; onboardingCommit: string | null; lastMergedCommit: string | null;
  tasks: Record<string, { preCommit: string | null; postCommit: string | null; headSha?: string; prNumber?: number; status: string }>;
}>;
type BranchOrigin = {
  runId: string;
  armId: string;
  fromTaskId: string;
  decisionOverrideApplied: boolean;
};
export interface ExecutionHistory {
  branchedFrom?: BranchOrigin;
  sourceVerdictSha256?: string;
  resumedFrom?: { armId: string; taskId?: string; postCommit?: string; timestamp: string; full: boolean }[];
  originalReleaseId?: string;
  originalEngineDigest?: string;
  execution?: Engine;
}
export interface Provenance extends Engine, HarnessIdentity, ExecutionHistory {
  reworkBudget?: { maxRounds: number };
  handoffJudge?: { model: string; reasoningEffort: string };
  schemaVersion: 1;
  track: Fingerprint & { trackVersion: string };
  workflows: Fingerprint[];
  models: (Fingerprint & { custom: boolean })[];
  profile: Fingerprint;
  environment: { platform: string; arch: string; node: string; git: string; fingerprint: string };
  taskCommits: CommitMap;
  config: Record<string, unknown>;
  trust: Trust;
  deviations: string[];
  autoApprovals?: ReturnType<typeof import('./approval-history.js').approvalLog>;
  reportDigests?: Record<string, string>;
}

export interface Forensics {
  baselineTestsDeleted: string[];
  weakening: { taskId: string; path: string; marker: string }[];
  boundaryAttempts: number;
  networkAttempts: number;
  traceCoverage: { found: number; attempted: number; invalid: number };
  protectedFiles: { path: string; expected: string | null; actual: string | null; matched: boolean }[];
}
export function reportTrust(report: { audit: { status: string }; provenance: { trust: Trust } }): Trust {
  return lowestTrust([report.audit.status === 'PASS' ? report.provenance.trust : undefined]);
}

export function lowestTrust(levels: (Trust | undefined)[]): Trust {
  return tiers[Math.max(...(levels.length ? levels.map(t => t && tiers.includes(t) ? tiers.indexOf(t) : 2) : [2]))];
}
