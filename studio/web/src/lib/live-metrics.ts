import { activeArmMs, armTokens } from '../../../src/core/run-cost';
import { isDeliveredPassed, isOracleQuestion } from '../../../src/core/run-progress';
import type { OracleExchange, RunState } from '../types';

export function liveMetrics(state: RunState, exchanges?: OracleExchange[]) {
  const questions = new Map<string, number>();
  for (const entry of exchanges ?? []) {
    if (isOracleQuestion(entry)) questions.set(entry.armId, (questions.get(entry.armId) ?? 0) + 1);
  }
  return Object.values(state.arms).map(arm => ({
    id: arm.armId, status: arm.status,
    passed: arm.tasks.filter(task => isDeliveredPassed(state, arm, task)).length,
    total: arm.tasks.length,
    tokens: armTokens(arm),
    elapsed: activeArmMs(arm, []),
    questions: exchanges ? questions.get(arm.armId) ?? 0 : undefined,
  }));
}
