export type ProviderLimitReason = 'quota_exhausted' | 'rate_limited';

export type InfrastructureFaultReason =
  | 'transport'
  | 'unresumable'
  | 'rejected'
  | 'protocol'
  | 'unconfirmed'
  | 'timeout'
  | 'finish_reason';

export type ExecutionFault =
  | { category: 'cancelled' }
  | { category: 'provider_limit'; reason: ProviderLimitReason; status?: number }
  | {
    category: 'infrastructure';
    reason: InfrastructureFaultReason;
    status?: number;
    source?: 'agent' | 'supervisor' | 'oracle';
  }
  | { category: 'agent_outcome' };

export class ExecutionFaultError extends Error {
  constructor(readonly fault: ExecutionFault, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExecutionFaultError';
  }
}

export function isExecutionFaultError(error: unknown): error is ExecutionFaultError {
  return error instanceof ExecutionFaultError;
}

export function isBlockingInfraFault(
  fault: ExecutionFault | undefined,
): fault is Extract<ExecutionFault, { category: 'provider_limit' | 'infrastructure' }> {
  return fault?.category === 'provider_limit' || fault?.category === 'infrastructure';
}
