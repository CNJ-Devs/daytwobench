import type { PolicyFeedMock } from '../../../mock_services/policy_feed.ts';
import type { SpecSourceMock } from '../../../mock_services/spec_source.ts';

export type ParameterTypeHint = 'string' | 'integer' | 'decimal' | 'boolean' | 'money';

export interface CustomParameterTypeDef {
  name: string;
  regexps: string[];
  typeHint: ParameterTypeHint;
  preferForRegexpMatch: boolean;
  useForSnippets: boolean;
  deprecated?: boolean;
  replacement?: string;
  sunsetRelease?: string;
}

export interface StepDefinitionRecord {
  id: string;
  expression: string;
  dialect: string;
  tags: string[];
  priority: number;
  version: number;
}

export interface SingleMatchOutcome {
  matched: boolean;
  args: unknown[];
}

export interface EngineError {
  code: string;
  message: string;
  [key: string]: unknown;
}

export interface StepBridgeOptions {
  dataDir?: string;
  specSource?: SpecSourceMock;
  policyFeed?: PolicyFeedMock;
  repoRoot?: string;
}

export interface StepBridgeEngine {
  matchExpression(input: { expression: string; text: string }): Promise<{ ok: true; matched: boolean; args: unknown[] } | { ok: false; error: EngineError }>;
  matchLegacyDialect?(input: { pattern: string; text: string }): { ok: true; dialect: string; matched: boolean; args: string[] } | { ok: false; error: EngineError };
  pingWorker(): Promise<{ ok: boolean; rpcVersion: number }>;
  close(): Promise<void>;
  [method: string]: unknown;
}
