import type { ModelBinding } from './model-contract.js';
import type { SandboxMode } from './tool-contract.js';
// Portable, browser-safe descriptions. Machine observations are never part of a plugin.
export const protocols = ['anthropic-messages', 'openai-chat', 'openai-responses', 'offline'] as const;
export type HarnessProtocol = typeof protocols[number];
export const protocolRoutes = {
  'anthropic-messages': '/v1/messages',
  'openai-chat': '/v1/chat/completions',
  'openai-responses': '/v1/responses',
} as const;
export const defaultHarness = 'codex-cli';
export const builtInHarnesses = [defaultHarness, 'claude-code', 'opencode'] as const;
export interface HarnessChoice {
  id: string;
  displayName: string;
  protocol: HarnessProtocol;
  origin: 'builtin' | 'custom';
  digest: string;
  sandboxes: SandboxMode[];
  detected: boolean;
  version?: string;
  dockerVersion?: string;
  dockerReady?: boolean;
  dockerReason?: string;
}
export interface HarnessIdentity {
  harness: string;
  harnessVersion?: string;
  harnessDigest: string;
  harnessRuntimeDigest?: string;
}
export const harnessTemplate = {
  schemaVersion: 1,
  id: 'custom-agent',
  displayName: 'Custom Agent',
  executable: 'custom-agent',
  protocol: 'openai-chat',
  events: 'normalized-jsonl',
  args: ['run', '--json', '--model', '{{model}}'],
  resumeArgs: ['--resume', '{{sessionId}}'],
  providerEnv: { baseUrl: 'OPENAI_BASE_URL', apiKey: 'OPENAI_API_KEY' },
} as const;
export function harnessSupportsModel(harness: Pick<HarnessChoice, 'id' | 'protocol'> | undefined,
  model: ModelBinding) {
  if (!harness || harness.id === defaultHarness)
    return model.runner === 'codex-cli' || model.runner === 'http-adapter' && !!model.bridge;
  return model.runner === 'harness' && model.protocol === harness.protocol &&
    (!model.harnesses || model.harnesses.includes(harness.id));
}
