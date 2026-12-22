import { MAX_TEXT_INPUT_CHARS } from './input-limits.js';
export const DEFAULT_PROFILE_ID = 'strict-po';
export const efforts = ['persistent', 'ultra', 'max', 'xhigh', 'high', 'medium', 'low'] as const;
export const defaultCapAction = 'graceful_wrapup';
export const capActions = [defaultCapAction, 'stop'] as const;
export const profileLimits = {
  name: 120, description: 1024, systemPrompt: MAX_TEXT_INPUT_CHARS, personaPrompt: 16384, noSpoilerRule: 16384,
  maxEnvRecoveryNudges: 2,
} as const;
