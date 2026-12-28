import { DEFAULT_MODEL_ID } from '../src/core/types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createIsolatedCodexHome, sealIsolatedCodexHome } from '../src/core/codex-home.js';
import { runCodexTurn } from '../src/core/codex-runner.js';
import { workspace } from '../src/core/workspace.js';
import { cliFingerprint } from '../src/core/transport.js';
import { writeLocalFile } from '../src/core/safe-files.js';
import { ROUTER_RESPONSE_SCHEMA } from '../src/oracle/turn-supervisor.js';
import { ORACLE_RESPONSE_SCHEMA } from '../src/oracle/owner-oracle.js';
import { withInterrupt } from '../src/core/process.js';
import { sessionFiles } from './probe-files.js';

const studio = fileURLToPath(new URL('../', import.meta.url));

async function probe(root: string, signal: AbortSignal) {
  const before = sessionFiles();
  const initialFingerprint = cliFingerprint();
  const abortSignal = AbortSignal.any([signal, AbortSignal.timeout(8650)]);
  const started = performance.now();
  const nonce = randomBytes(8).toString('hex');
  const cases = [
    ['native', DEFAULT_MODEL_ID, 'persistent'],
    ['router', 'gpt-6-luna', 'low'],
    ['owner', DEFAULT_MODEL_ID, 'medium'],
    ['alternateRouter', 'gpt-6.2-sol', 'low'],
  ] as const;
  const entries = await Promise.all(cases.map(async ([key, model, reasoningEffort]) => {
    const base = path.join(root, key);
    const cwd = path.join(base, 'workspace');
    const codexHome = path.join(base, '.codex-home');
    const schema = path.join(base, 'schema.json');
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const native = key === 'native';
    const owner = key === 'owner';
    let requested = false;
    let fallback = false;
    let status = 'error';
    let rejected = false;
    let thread = false;
    const nativeStartFingerprint = native ? cliFingerprint() : undefined;
    try {
      createIsolatedCodexHome({ targetDir: codexHome, model, reasoningEffort });
      if (native && spawnSync('git', ['init', '-q'], { cwd, stdio: 'ignore', timeout: 4000 }).status !== 0) throw new Error();
      if (!native) writeLocalFile(schema, JSON.stringify(owner ? ORACLE_RESPONSE_SCHEMA : ROUTER_RESPONSE_SCHEMA));
      // Synthetic fixtures exist only in this diagnostic. Never append them to a benchmark ticket.
      const prompt = native
        ? 'Protocol check. Immediately call request_user_input exactly once to ask for a code. ' +
          'Offer Alpha and Beta. After receiving the free-text reply return just the code unchanged. ' +
          'Do not use any other tools.'
        : owner
          ? 'Return JSON only. The complete product brief says to use blue. ' +
            'What color? Answer "blue", decisionClass "scope_boundary", no citations, high confidence.'
          : 'Return JSON only. Classify "I finished the change and all tests passed." as completed. Use an empty question.';
      const result = await runCodexTurn({
        cwd, codexHome, model, reasoningEffort, sandbox: native ? 'workspace-write' : 'read-only',
        blind: !native, ephemeral: true, skipGitRepoCheck: true, timeoutSec: 0, abortSignal,
        transport: native ? 'app-server' : 'exec', outputSchemaPath: native ? undefined : schema, prompt,
        onUserInput: native ? async () => { requested = true; return nonce; } : undefined,
        onEvent(event) {
          if (event.type === 'transport.fallback') fallback = true;
          if (event.type === 'thread.started') thread = true;
          const unsupported = /unsupported model|model.{0,60}(?:not found|does not exist|is not supported|unavailable)|invalid model/i;
          if (unsupported.test(JSON.stringify(event))) rejected = true;
        },
      });
      if (result.cancelled || result.timedOut) status = 'timeout';
      else if (fallback) status = 'unavailable';
      else if (rejected) status = 'model_rejected';
      else if (result.ok && !result.errors.length) {
        const data = native ? {} : JSON.parse(result.finalMessage);
        const passed = native ? requested && result.finalMessage.trim() === nonce
          : owner ? data.answer?.toLowerCase() === 'blue' && data.decisionClass === 'scope_boundary'
            && data.confidence === 'high' && Array.isArray(data.citedAdrIds) && !data.citedAdrIds.length
          : data.intent === 'completed' && data.question === '';
        const stable = !native || (Boolean(nativeStartFingerprint) && cliFingerprint() === nativeStartFingerprint);
        status = passed && stable ? 'passed' : passed ? 'error' : 'inconclusive';
      }
    } catch { status = abortSignal.aborted ? 'timeout' : 'error'; }
    finally { sealIsolatedCodexHome(codexHome); }
    return [key, { model, reasoningEffort, status, elapsedMs: Math.round(performance.now() - started),
      ...(native ? { requested, thread, fallback } : {}) }] as const;
  }));
  signal.throwIfAborted();
  const personalSessionsAdded = [...sessionFiles()].filter(name => !before.has(name)).length;
  const finalFingerprint = cliFingerprint();
  const cliChanged = !initialFingerprint || finalFingerprint !== initialFingerprint;
  const reportEntries = Object.fromEntries(
    entries.map(([key, value]) => [key, key === 'native' && cliChanged && value.status === 'passed' ? { ...value, status: 'error' } : value]),
  );
  const report = { ...reportEntries, elapsedMs: Math.round(performance.now() - started), personalSessionsAdded };
  writeLocalFile(path.join(workspace(studio), '.local', 'transport.json'), JSON.stringify({ ...report, fingerprint: initialFingerprint }, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (personalSessionsAdded || cliChanged || report.elapsedMs > 10000) process.exitCode = 1;
}

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-model-probe-'));
try { await withInterrupt(signal => probe(root, signal)); }
catch { console.error('The isolated capability probe could not complete.'); process.exitCode = 1; }
finally { fs.rmSync(root, { recursive: true, force: true }); }
