import fs from 'node:fs';
import { openPrivateOutput, redactSecrets } from './codex-home.js';
import type { TurnOptions, TurnResult } from './harness.js';
import type { ManagedRunResult } from './process.js';

type Output = Omit<TurnResult, keyof ManagedRunResult | 'rawJsonlPath' | 'status' | 'retryAfterSec'> & {
  process: ManagedRunResult & Pick<TurnResult, 'status' | 'retryAfterSec'>;
};

// Callers emit sanitized events only. Never copy the child process's streams
// or transport diagnostics into the public turn result.
export async function recordTurn(opts: TurnOptions,
  run: (emit: NonNullable<TurnOptions['onEvent']>) => Promise<Output>, sourceHome?: string): Promise<TurnResult> {
  let log: number | undefined, last: number | undefined;
  try {
    if (opts.rawJsonlPath) log = openPrivateOutput(opts.rawJsonlPath, true, sourceHome);
    if (opts.lastMessagePath) last = openPrivateOutput(opts.lastMessagePath, false, sourceHome, log);
    const { process, ...turn } = await run(event => {
      if (opts.controllerTurn !== undefined) event = { ...event, controllerTurn: opts.controllerTurn };
      if (log !== undefined) fs.writeFileSync(log, JSON.stringify(event) + '\n');
      opts.onEvent?.(event);
    });
    if (process.lineOverflow) {
      turn.protocolError = true;
      turn.ok = false;
      turn.finalMessage = '';
      turn.errors.push('Process line exceeded byte limit.');
    }
    turn.finalMessage = redactSecrets(turn.finalMessage);
    if (last !== undefined) fs.writeFileSync(last, turn.finalMessage);
    const { exitCode, cancelled, timedOut, idleStalled, elapsedMs, status, retryAfterSec } = process;
    return {
      ...turn, exitCode, cancelled, timedOut, idleStalled, elapsedMs, ...(process.lineOverflow && { lineOverflow: true }),
      rawJsonlPath: opts.rawJsonlPath ? redactSecrets(opts.rawJsonlPath) : null,
      ...((!turn.ok || !turn.finalMessage.trim()) && typeof status === 'number' && { status }),
      ...(typeof retryAfterSec === 'number' && { retryAfterSec }),
    };
  } finally {
    if (log !== undefined) fs.closeSync(log);
    if (last !== undefined) fs.closeSync(last);
  }
}
