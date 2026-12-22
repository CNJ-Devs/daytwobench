import type { SandboxMode } from './tool-contract.js';
import { hashInspectedFile } from './hash.js';
import { builtIn, detectHarness, harnessDigest, HarnessStore, harnessSandboxes, hostProgram, runHarness, type HarnessDefinition } from './harness-registry.js';
import { defaultHarness, type HarnessChoice } from './harness-contract.js';
import { dockerHealth, imageCatalog, imageRuntime } from './docker.js';
import { CompatibilityError, type Finding } from './compatibility.js';
import type { RunState } from './types.js';

const binaryHashes = new Map<string, string>();
export function binaryHash(record: HarnessDefinition) {
  const program = hostProgram(record);
  if (!program) return;
  const cached = binaryHashes.get(program.fingerprint);
  if (cached) return cached;
  const value = hashInspectedFile(program.binary, program.stat);
  if (binaryHashes.size > 128) binaryHashes.clear();
  binaryHashes.set(program.fingerprint, value);
  return value;
}

export function describeHarness(record: HarnessDefinition) {
  return { id: record.id, displayName: record.displayName, protocol: record.protocol, digest: harnessDigest(record),
    sandboxes: harnessSandboxes(record), origin: builtIn(record.id) ? 'builtin' as const : 'custom' as const };
}

export async function harnessCatalog(root: string): Promise<HarnessChoice[]> {
  const list = new HarnessStore(root).list();
  const versions = new Map<string, string | undefined>();
  const queue = [...list];
  const images = imageCatalog(list.map(h => h.executable));
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (;;) {
      const record = queue.shift();
      if (!record) break;
      versions.set(record.id, await detectHarness(record));
    }
  }));
  const docker = await images;
  return list.map(record => ({
    ...describeHarness(record), detected: !!hostProgram(record), version: versions.get(record.id),
    ...docker.get(record.executable),
  }));
}

export function registeredHarness(root: string, id?: string) {
  try { return new HarnessStore(root).get(id); }
  catch { throw new CompatibilityError([{ code: 'harness_missing', detail: id ?? defaultHarness }]); }
}

export function harnessFindings(record: HarnessDefinition, mode: SandboxMode, until?: number, pin?: string): Finding[] {
  if (!harnessSandboxes(record).includes(mode)) return [{ code: 'harness_sandbox', detail: record.id }];
  if (mode === 'docker') {
    try {
      if (!pin) {
        const health = dockerHealth(until, record.executable);
        if (health.available) return [];
        const advice = harnessSandboxes(record).includes('seatbelt') ? ' Choose Seatbelt or fix Docker before launching.' : '';
        return [{ code: 'sandbox_unavailable', detail: (health.reason ?? 'Docker unavailable.') + advice,
          diagnostic: { code: health.code, params: health.params } }];
      }
      const image = imageRuntime(record.executable, until);
      if (pin && image.id !== 'sha256:' + pin) return [{ code: 'harness_unavailable', detail: 'Docker image changed · ' + record.id }];
    } catch (e) { return [{ code: 'sandbox_unavailable', detail: (e as Error).message }]; }
  } else if (record.id !== defaultHarness && !hostProgram(record)) return [{ code: 'harness_unavailable', detail: record.executable }];
  return [];
}

export function assertHarness(record: HarnessDefinition, mode: SandboxMode, pin?: string) {
  const findings = harnessFindings(record, mode, undefined, pin);
  if (findings.length) throw new CompatibilityError(findings);
}

// Freeze the actual runtime used by the worker. An offline regrade never needs a CLI.
export async function identifyRuntime(state: RunState, dir: string, injected = false) {
  const record = runHarness(dir, state);
  const mode = state.isolationMode;
  const mock = injected && record.id === defaultHarness;
  let version: string | undefined, digest: string | undefined;
  if (state.harnessRuntimeDigest && !mock && mode !== 'docker') verifyBinary(record, state.harnessRuntimeDigest);
  if (mock) version = 'injected';
  else if (mode === 'docker') {
    const image = imageRuntime(record.executable);
    digest = image.id.slice(7);
    version = image.version;
  } else {
    version = await detectHarness(record);
    digest = binaryHash(record);
    if (!digest)
      throw new CompatibilityError([{ code: 'harness_unavailable', detail: record.id }]);
  }
  const nextVersion = version ?? 'unreported';
  if (state.harnessRuntimeDigest && (state.harnessRuntimeDigest !== digest ||
      (state.harnessVersion !== undefined && state.harnessVersion !== nextVersion)))
    throw new CompatibilityError([{ code: 'harness_unavailable', detail: 'The recorded runtime changed · ' + record.id }]);
  state.harnessVersion = nextVersion;
  state.harnessRuntimeDigest = digest;
}
export function verifyBinary(record: HarnessDefinition, expected?: string) {
  if (!expected || binaryHash(record) !== expected) throw new Error('The pinned agent executable changed.');
}
