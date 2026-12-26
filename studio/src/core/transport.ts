import path from 'node:path';
import { hostBinary } from './host-requirements.js';
import { readLocalFile } from './safe-files.js';

export function installedCli() {
  const binary = hostBinary('codex');
  if (!binary) return;
  const { file, stat } = binary;
  return { file, fingerprint: [stat.dev, stat.ino, stat.size, stat.mtimeMs].join('-') };
}
export const cliFingerprint = () => installedCli()?.fingerprint;

// Opt in only after a same-turn handshake on the currently installed binary.
export function agentTransport(root: string): 'app-server' | 'exec' {
  try {
    const record = JSON.parse(readLocalFile(path.join(root, '.local', 'transport.json'), 8192) ?? '{}');
    if (record.native?.status === 'passed' && record.personalSessionsAdded === 0 &&
        record.fingerprint && record.fingerprint === cliFingerprint()) return 'app-server';
  } catch { /* Missing or invalid evidence cannot enable a native turn. */ }
  return 'exec';
}
