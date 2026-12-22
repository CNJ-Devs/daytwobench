import { isOracleQuestion } from './run-progress.js';
import { addUsage, emptyUsage, type ArmVerdict, type OracleExchange } from './types.js';

export const escalationApproval = 'You may proceed within the scope of the current ticket and all existing ' +
  'constraints. This approval does not change any product rule.';

export function summarizeOracle(exchanges: OracleExchange[]) {
  const oracle = {
    totalQuestions: 0, autoApprovedCount: 0, explicitAdrHits: 0, scopeBoundaryHits: 0,
    implementationFreedomHits: 0, totalOracleTokens: 0, exchanges,
  };
  let oracleUsage = emptyUsage();
  for (const entry of exchanges) {
    oracleUsage = addUsage(oracleUsage, entry.usage);
    if (isOracleQuestion(entry)) oracle.totalQuestions++;
    if (entry.channel === 'auto_approve') oracle.autoApprovedCount++;
    if (entry.decisionClass === 'explicit_adr') oracle.explicitAdrHits++;
    if (entry.decisionClass === 'scope_boundary') oracle.scopeBoundaryHits++;
    if (entry.decisionClass === 'implementation_freedom') oracle.implementationFreedomHits++;
  }
  oracle.totalOracleTokens = oracleUsage.totalTokens;
  return { oracle, oracleUsage };
}

export function approvalLog(arms: Record<string, ArmVerdict>, enabled: boolean) {
  const entries = Object.values(arms).flatMap(arm => arm.oracle.exchanges)
    .filter(e => e.channel === 'auto_approve')
    .map(({ armId, taskId, turn, timestamp, question, answer, requestChannel, planBehaviors }) => ({
      armId, taskId, turn, timestamp, question, answer, requestChannel, planBehaviors,
      channel: 'auto_approve' as const, decisionClass: 'auto_approved' as const,
    }));
  return { enabled, count: entries.length, entries };
}
