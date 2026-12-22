import type { FlagDefinition } from './types.ts';

export interface TargetExport {
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

// TODO: remove old XML fallback once legacy console finishes migrating.
export const ACTIVE_TARGETS = ['Target-Cobalt', 'Target-Vanguard'] as const;

export function exportBundle(targetName: string, tenantId: string, flags: FlagDefinition[]): TargetExport | null {
  if (targetName === 'Target-Cobalt') {
    return {
      headers: { 'X-Cobalt-Profile': 'standard-v1' },
      body: {
        target: 'Target-Cobalt',
        tenantId,
        flags: flags.map((f) => ({ key: f.key, enabled: f.enabled, defaultVariation: f.defaultVariation })),
      },
    };
  }
  if (targetName === 'Target-Vanguard') {
    return {
      headers: { 'X-Vanguard-Format': 'legacy-flat' },
      body: {
        target: 'Target-Vanguard',
        tenantId,
        entries: flags.map((f) => ({ k: f.key, on: f.enabled, def: f.defaultVariation })),
      },
    };
  }
  return null;
}
