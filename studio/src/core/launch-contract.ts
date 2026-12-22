import { DEFAULT_PROFILE_ID } from './profile-contract.js';

export const DEFAULT_ARM_ID = 'agent-default';
export const trialCounts = [1, 3, 5] as const;
export const maxSuiteRuns = 256;
export const maxSuiteAxis = 128;
export const maxReworkRounds = 2;

export const launchDefaults = {
  profileId: DEFAULT_PROFILE_ID,
  concurrency: 5,
  isolationMode: 'seatbelt' as const,
  oracleEnabled: true,
  autoApproveEscalations: false,
  reworkEnabled: true,
  handoffQaEnabled: true,
  maxReworkRounds,
  maxConsecutiveFailures: 0,
  maxTotalTokens: 0,
};
