import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { engineIdentity, installation } from './core/release-info.js';
import { workspace } from './core/workspace.js';
import { autoCollect } from './core/releases.js';
import { BenchOrchestrator } from './engine/orchestrator.js';
import { claimLaunch, fillSuite, interruptRun, launchOptions, matchesLaunch, openRunChannel, resumeRequest,
  type ResumeOptions, type RetryOptions } from './engine/detached.js';
import { cleanupRunContainers } from './core/docker.js';

async function run() {
  const { values: v } = parseArgs({ options: {
    'run-id': { type: 'string' }, 'data-dir': { type: 'string' }, 'release-id': { type: 'string' }, action: { type: 'string' },
    'tracks-dir': { type: 'string' }, registry: { type: 'string' }, options: { type: 'string' },
  } });
  const id = v['run-id'], release = v['release-id'];
  if (!id || !v['data-dir'] || !release || release !== engineIdentity().releaseId ||
     path.basename(installation) !== release || !['start', 'retry', 'resume'].includes(v.action ?? '')) throw new Error('Invalid worker assignment.');
  const opts: RetryOptions & ResumeOptions = (v.action === 'resume' ? resumeRequest : launchOptions).parse(JSON.parse(v.options ?? '{}'));
  const root = workspace(installation, v['data-dir']);
  const studio = new BenchOrchestrator(root, v['tracks-dir'], {}, undefined, undefined, v.registry);
  const state = studio.store.loadState(id);
  if (!state) throw new Error('Unknown run.');
  const generation = process.env.DAYTWOBENCH_LAUNCH_TOKEN;
  delete process.env.DAYTWOBENCH_LAUNCH_TOKEN;
  const dir = studio.store.runDir(id);
  if (!generation || !matchesLaunch(dir, generation, process.ppid)) return;
  const stop = new AbortController();
  const cancel = () => {
    stop.abort();
    if (!studio.cancelRun(id)) {
      const latest = studio.store.loadState(id);
      if (latest?.status === 'created') {
        latest.status = 'cancelled';
        latest.finishedAt = new Date().toISOString();
        studio.settleCancelledArms(latest);
        studio.store.publishRunStatus(latest);
      }
    }
    return true;
  };
  const close = await openRunChannel(studio, id, release, cancel);
  let claimed = false;
  try { claimed = await claimLaunch(dir, generation); }
  finally { if (!claimed) await close(); }
  if (!claimed) return;
  process.once('SIGTERM', cancel);
  process.once('SIGINT', cancel);
  if (process.platform === 'darwin') {
    const awake = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    awake.once('error', () => { /* Sleep prevention is optional. The worker still owns the run. */ });
    awake.unref();
  }
  try {
    if (v.action === 'start') {
      await studio.checkPinnedTools(state, stop.signal);
      await studio.executeRun(id, opts, stop.signal);
    } else if (v.action === 'resume') {
      await studio.resumeRun(id, opts, stop.signal);
    } else {
      await studio.checkRetryTools(id, opts, stop.signal);
      await studio.retryRun(id, opts, stop.signal);
    }
  } catch (error) {
    if (stop.signal.aborted && error === stop.signal.reason) return;
    interruptRun(studio, id, 'The isolated worker could not finish. Verify its snapshots and environment.');
    process.exitCode = 1;
  } finally {
    if (state.isolationMode === 'docker') {
      try { cleanupRunContainers(id); } catch {
        studio.store.emitEvent(id, 'run.status', { error: 'Docker cleanup could not be confirmed.' });
      }
    }
    await close();
    if (state.suiteId) await fillSuite(studio, state.suiteId);
    await autoCollect(root);
  }
}
run().catch(() => { process.exitCode = 1; });
