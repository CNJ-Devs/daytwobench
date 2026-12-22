import type { AssertionResult } from './types.js';

type Attribution = 'unasked_ambiguity' | 'regression_introduced' | 'cleanup_residual' |
  'protected_violation' | 'cap_or_timeout' | 'env_or_infra' | 'assertion_failed';
export type Pattern = 'command_loop' | 'unverified_finish';
export interface Regression {
  taskId: string;
  assertionId: string;
}
export interface Causality extends Regression {
  culpritTaskId: string;
  commit: string;
  files: string[];
  crossingEpochs: boolean;
  probes: number;
}
export interface Observation {
  title: string;
  epoch?: string;
  tags?: string[];
  expectsOwnerDecision: boolean;
  attempted: boolean;
  asked: boolean;
  uncachedTokens: number;
  totalTokens: number;
  elapsedMs: number;
  filesTouched: number | null;
  causes: Attribution[];
  patterns: Pattern[];
  regressions: Regression[];
  rework: 'fixed' | 'failed' | 'none';
}
export interface Evolution {
  marginalMaintenanceTax: {
    tokenMultiplier: number | null;
    timeMultiplier: number | null;
    blastRadius: number | null;
    byEpoch: { epoch: string; blastRadius: number | null }[];
  };
  selfReworkChurn: { earlierAdditions: number; rewritten: number; ratio: number | null };
  regressionCausality: Causality[];
}
export type TaskRow = {
  passed: boolean;
  assertions: AssertionResult[];
  error?: string;
  expectedAssertions?: number;
  status?: 'passed' | 'failed' | 'not_reached';
  observation?: Observation;
};
export type TurnEntry = { turn: number; type: 'agent' | 'command' | 'file' | 'decision' | 'route' | 'failure'; text: string; passed?: boolean };
