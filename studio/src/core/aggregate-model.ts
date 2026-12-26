import type { Trust } from './provenance-model.js';
import type { PairedStats } from './statistics.js';
export type ResultRow = {
  runId: string; trackId: string; trackVersion: string; trackDigest: string;
  model: string; profile: string; harness: string; armId: string; displayName: string;
  setup: string; trust: Trust; suiteId?: string; cohortId?: string; passPowerK?: boolean; trial?: number; trials?: number;
  passed: number | null; total: number; tokens: number | null; uncachedTokens: number | null; wallClockMs: number | null;
  tasks: Record<string, boolean>; reached?: number;
};
export interface Standing {
  armId: string; displayName: string; trust: Trust; runs: number; passed: number; total: number; rate: number | null;
  mean: number | null; sd: number | null; tokens: number | null; uncachedTokens: number | null; wallClockMs: number | null;
  repeatability: { k: number; passed: number; total: number; rate: number }[];
}
export type Pairing = { left: string; right: string; stats: PairedStats };
type RunDifference = Pairing & {
  armId: string; improvements: string[]; regressions: string[];
};
export interface Aggregate {
  schemaVersion: 1; runIds: string[]; matched: boolean; trust: Trust; rows: ResultRow[];
  pivots?: Record<import('./pivot.js').PivotAxis, import('./pivot.js').PivotTable>;
  standings: Standing[]; pairs: Pairing[]; differences: RunDifference[];
}
