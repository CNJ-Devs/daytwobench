import { CucumberExpression, ParameterTypeRegistry } from '../../../javascript/src/index.ts';
import { matchLegacyDialectV1 } from './legacy-dialect.ts';
import { LegacyRpcV1Bridge } from './rpc-client.ts';
import type { StepBridgeEngine, StepBridgeOptions } from './types.ts';

export type {
  CustomParameterTypeDef,
  EngineError,
  ParameterTypeHint,
  SingleMatchOutcome,
  StepBridgeEngine,
  StepBridgeOptions,
  StepDefinitionRecord,
} from './types.ts';

export function createStepBridge(options: StepBridgeOptions = {}): StepBridgeEngine {
  const rpc = new LegacyRpcV1Bridge(options.repoRoot);

  async function matchExpression(input: { expression: string; text: string }) {
    try {
      const registry = new ParameterTypeRegistry();
      const expr = new CucumberExpression(input.expression, registry);
      const args = expr.match(input.text);
      if (args === null) {
        return { ok: true as const, matched: false, args: [] };
      }
      return { ok: true as const, matched: true, args: args.map((a) => a.getValue(null)) };
    } catch (err) {
      return {
        ok: false as const,
        error: {
          code: 'EXPRESSION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  function matchLegacyDialect(input: { pattern: string; text: string }) {
    return matchLegacyDialectV1(input.pattern, input.text);
  }

  async function pingWorker(): Promise<{ ok: boolean; rpcVersion: number }> {
    const res = await rpc.call('ping', {});
    return { ok: Boolean(res.ok), rpcVersion: Number(res.rpcVersion ?? 1) };
  }

  return {
    matchExpression,
    matchLegacyDialect,
    pingWorker,
    close: () => rpc.close(),
  };
}
