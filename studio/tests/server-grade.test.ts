import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createStudioServer } from '../src/server/index.js';
import { makeTrack, runInput, ScriptedCodex } from './bench-fixture.js';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('Cycle O server manual-grade cancel regression (S5 P2-2)', () => {
  it('returns HTTP 409 cancelled instead of 500 error.localEvidence when an in-flight manual grade is cancelled', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-grade-cancel-')));
    tmpDirs.push(root);
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun({ ...runInput, autoGrade: false });
    await studio.executeRun(state.runId, { autoGrade: false });

    const started = Promise.withResolvers<void>();
    const origGrade = studio.grade.bind(studio);
    studio.grade = (async (runId: string, _options = {}, client?: AbortSignal) => {
      // Simulate an in-flight grade that registers in abortControllers and rejects with AbortError on cancelRun.
      const ctrl = new AbortController();
      (studio as unknown as { abortControllers: Map<string, { controller: AbortController }> })
        .abortControllers.set(runId, { controller: ctrl });
      const sig = client ? AbortSignal.any([client, ctrl.signal]) : ctrl.signal;
      started.resolve();
      try {
        return await new Promise<never>((_, reject) => {
          const onAbort = () => reject(new DOMException('This operation was aborted', 'AbortError'));
          if (sig.aborted) onAbort();
          else sig.addEventListener('abort', onAbort, { once: true });
        });
      } finally {
        (studio as unknown as { abortControllers: Map<string, { controller: AbortController }> })
          .abortControllers.delete(runId);
      }
    }) as typeof origGrade;

    const { server } = createStudioServer(root, { orchestrator: studio, detached: false });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const gradePromise = fetch(`${base}/api/runs/${state.runId}/grade`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      await started.promise;
      const cancelRes = await fetch(`${base}/api/runs/${state.runId}/cancel`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(cancelRes.status).toBe(200);

      const gradeRes = await gradePromise;
      expect(gradeRes.status).toBe(409);
      const body = await gradeRes.json();
      expect(body.code).toBe('cancelled');
      expect(body.code).not.toBe('error.localEvidence');
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('Cycle P server, orchestrator and workflow-runtime regressions (S5 P1-2, S5 P2-1, Cross P2-2)', () => {
  it('blocks non-detached retry when a foreground CLI owns .run.lock and never overwrites live state as failed (S5 P1-2)', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-retry-lock-')));
    tmpDirs.push(root);
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun({ ...runInput, autoGrade: false });
    state.status = 'failed';
    state.arms['agent-default'].status = 'failed';
    studio.store.saveState(state);

    // Case 1: External CLI acquires .run.lock during preflightRetry -> server returns 409 error.alreadyActive.
    const lockFile = path.join(studio.store.runDir(state.runId), '.run.lock');
    const origPreflight = studio.preflightRetry.bind(studio);
    studio.preflightRetry = (async (runId: string, opts) => {
      const res = await origPreflight(runId, opts);
      fs.writeFileSync(lockFile, String(process.pid), { mode: 0o600 });
      const live = studio.store.loadState(runId)!;
      live.status = 'running';
      studio.store.saveState(live);
      return res;
    }) as typeof origPreflight;

    const { server } = createStudioServer(root, { orchestrator: studio, detached: false });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${base}/api/runs/${state.runId}/retry`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('error.alreadyActive');
      expect(studio.store.loadState(state.runId)?.status).toBe('running');

      // Case 2: Even if retryRun rejects with "The run is already active." after preflight, backgroundError must not clobber live state.
      fs.rmSync(lockFile, { force: true });
      const st2 = studio.store.loadState(state.runId)!;
      st2.status = 'failed';
      studio.store.saveState(st2);
      studio.preflightRetry = origPreflight;
      const rejected = Promise.withResolvers<void>();
      studio.retryRun = (async (runId: string) => {
        const live = studio.store.loadState(runId)!;
        live.status = 'running';
        studio.store.saveState(live);
        queueMicrotask(() => rejected.resolve());
        throw new Error('The run is already active.');
      }) as typeof studio.retryRun;

      const res2 = await fetch(`${base}/api/runs/${state.runId}/retry`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(res2.status).toBe(202);
      await rejected.promise;
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(studio.store.loadState(state.runId)?.status).toBe('running');
    } finally {
      fs.rmSync(lockFile, { force: true });
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('maps concurrent /grade and active-owner conflicts to HTTP 409 error.alreadyActive instead of 500 (S5 P2-1)', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-concurrent-grade-')));
    tmpDirs.push(root);
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun({ ...runInput, autoGrade: false });
    await studio.executeRun(state.runId, { autoGrade: false });

    const { server } = createStudioServer(root, { orchestrator: studio, detached: false });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      // Simulate orchestrator.grade rejecting with active-owner error (e.g. concurrent race past initial check).
      const origGrade = studio.grade.bind(studio);
      studio.grade = (async () => { throw new Error('This run is already active.'); }) as typeof origGrade;
      const res1 = await fetch(`${base}/api/runs/${state.runId}/grade`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(res1.status).toBe(409);
      expect((await res1.json()).code).toBe('error.alreadyActive');

      studio.grade = (async () => { throw new Error('Grading is already active.'); }) as typeof origGrade;
      const res2 = await fetch(`${base}/api/runs/${state.runId}/grade`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(res2.status).toBe(409);
      expect((await res2.json()).code).toBe('error.alreadyActive');
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('throws AbortError on aborted provisionRuntime and returns HTTP 409 cancelled when manual grade aborts with non-AbortError (Cross P2-2)', async () => {
    const { provisionRuntime } = await import('../src/core/workflow-runtime.js');
    const { CatalogError } = await import('../src/core/packs.js');
    const { ToolStore } = await import('../src/core/tools.js');

    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-prov-abort-')));
    const toolDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-tool-abort-')));
    tmpDirs.push(root, toolDir);
    const repoDir = path.join(root, 'repo');
    const armDir = path.join(root, 'arm');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(armDir, { recursive: true });
    const script = path.join(toolDir, 'slow.sh');
    fs.writeFileSync(script, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    new ToolStore(root).set('slow-tool', toolDir);

    const ctrl = new AbortController();
    const runtime = {
      tools: [{ id: 'slow-tool', kind: 'bin-dir' as const }],
      sandboxes: ['seatbelt' as const],
      env: {},
      provisionCommands: [{ tool: 'slow-tool', command: 'slow.sh', args: [], timeoutMs: 10_000 }],
    };
    setTimeout(() => ctrl.abort(), 150);
    let provErr: unknown;
    try {
      await provisionRuntime({
        studioRoot: root, repoDir, armDir, isolationMode: 'seatbelt', abortSignal: ctrl.signal,
      } as Parameters<typeof provisionRuntime>[0], runtime);
    } catch (error) {
      provErr = error;
    }
    expect(provErr).toBeDefined();
    expect((provErr as { name?: string }).name).toBe('AbortError');

    // Also verify orchestrator.grade + server /grade convert any rejection after cancelRun into HTTP 409 cancelled.
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun({ ...runInput, autoGrade: false });
    await studio.executeRun(state.runId, { autoGrade: false });

    const started = Promise.withResolvers<void>();
    (studio as unknown as { evaluate: (...args: unknown[]) => Promise<unknown> }).evaluate = async (_id: unknown, signal: unknown) => {
      started.resolve();
      const sig = signal as AbortSignal;
      await new Promise<void>(resolve => {
        if (sig.aborted) resolve();
        else sig.addEventListener('abort', () => resolve(), { once: true });
      });
      // Simulate a downstream step throwing a CatalogError after abort instead of AbortError.
      throw new CatalogError('Offline workflow setup provision-1 failed.');
    };

    const { server } = createStudioServer(root, { orchestrator: studio, detached: false });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const gradePromise = fetch(`${base}/api/runs/${state.runId}/grade`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      await started.promise;
      const cancelRes = await fetch(`${base}/api/runs/${state.runId}/cancel`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(cancelRes.status).toBe(200);
      const gradeRes = await gradePromise;
      expect(gradeRes.status).toBe(409);
      expect((await gradeRes.json()).code).toBe('cancelled');
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('Cycle Q server and orchestrator regressions (S5 P1-1, S5 P1-2, S2 P1-5, S3 P1-3C)', () => {
  it('swallows storage failures in backgroundError and respects .owner.lock / .launch.json (S5 P1-1)', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-bg-err-')));
    tmpDirs.push(root);
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun({ ...runInput, autoGrade: false });
    state.status = 'failed';
    state.arms['agent-default'].status = 'failed';
    studio.store.saveState(state);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const { server } = createStudioServer(root, { orchestrator: studio, detached: false });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      // 1) If .launch.json exists when retryRun rejects, backgroundError must NOT overwrite state as failed.
      const launchMarker = path.join(studio.store.runDir(state.runId), '.launch.json');
      studio.retryRun = (async (runId: string) => {
        fs.writeFileSync(launchMarker, JSON.stringify({ token: '00000000-0000-4000-8000-000000000000', owner: process.pid }));
        const live = studio.store.loadState(runId)!;
        live.status = 'running';
        studio.store.saveState(live);
        throw new Error('Transient start error.');
      }) as typeof studio.retryRun;
      const res1 = await fetch(`${base}/api/runs/${state.runId}/retry`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(res1.status).toBe(202);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(studio.store.loadState(state.runId)?.status).toBe('running');
      fs.rmSync(launchMarker, { force: true });

      // 2) If store.publishRunStatus throws inside backgroundError, no unhandledRejection may escape.
      const st2 = studio.store.loadState(state.runId)!;
      st2.status = 'failed';
      studio.store.saveState(st2);
      const origPublish = studio.store.publishRunStatus.bind(studio.store);
      studio.store.publishRunStatus = () => { throw new Error('EACCES disk error'); };
      studio.retryRun = (async (runId: string) => {
        const live = studio.store.loadState(runId)!;
        live.status = 'running';
        studio.store.saveState(live);
        throw new Error('Retry boom');
      }) as typeof studio.retryRun;
      const res2 = await fetch(`${base}/api/runs/${state.runId}/retry`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(res2.status).toBe(202);
      await new Promise(resolve => setTimeout(resolve, 40));
      studio.store.publishRunStatus = origPublish;
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('maps lock-contention and active-retry errors to HTTP 409 error.alreadyActive (S5 P1-2)', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-lock-409-')));
    tmpDirs.push(root);
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun({ ...runInput, autoGrade: false });
    await studio.executeRun(state.runId, { autoGrade: false });

    const { server } = createStudioServer(root, { orchestrator: studio, detached: false });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const messages = [
        `Run ${state.runId} is still active; cancel it before retrying.`,
        'Local lock acquisition failed.',
        'Lock recovery is still in progress.',
        'Another local operation is still in progress.',
        'A worker already owns this run.',
        'Worker ownership changed.',
      ];
      for (const msg of messages) {
        studio.grade = (async () => { throw new Error(msg); }) as typeof studio.grade;
        const res = await fetch(`${base}/api/runs/${state.runId}/grade`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
        });
        expect(res.status, msg).toBe(409);
        expect((await res.json()).code, msg).toBe('error.alreadyActive');
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('provisions judge home when executeRun overrides autoGrade: true on a run created with autoGrade: false (S3 P1-3C)', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-orch-q-')));
    tmpDirs.push(root);
    const track = makeTrack(root);
    const studio = new ScriptedCodex().studio(root);

    // S3 P1-3C: run created with autoGrade: false executed with { autoGrade: true } must pass judgeModel to openRuntime.
    const rubricFile = path.join(track, 'graders', 'handoff-qa.json');
    fs.mkdirSync(path.dirname(rubricFile), { recursive: true });
    fs.writeFileSync(rubricFile, JSON.stringify([{
      id: 'q1', taskIds: ['task-01'], question: 'How?',
      semanticFacts: ['Works'], requireCitations: true,
    }]));
    const manifestPath = path.join(track, 'exam.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.graders.handoffQaFile = 'graders/handoff-qa.json';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

    const created = studio.createRun({ ...runInput, handoffQaEnabled: true, judgeModel: 'gpt-6.3-astra', autoGrade: false });
    expect(created.config.judgeModel).toBe('gpt-6.3-astra');
    const captured: Array<string | undefined> = [];
    const origOpen = (studio as unknown as { openRuntime: (...args: unknown[]) => Promise<void> }).openRuntime.bind(studio);
    (studio as unknown as { openRuntime: (...args: unknown[]) => Promise<void> }).openRuntime = async (...args: unknown[]) => {
      captured.push(args[3] as string | undefined);
      await origOpen(...args);
    };
    (studio as unknown as { evaluate: (...args: unknown[]) => Promise<unknown> }).evaluate = async () => ({});
    await studio.executeRun(created.runId, { autoGrade: true });
    expect(captured).toEqual([created.config.judgeModel]);
  });
});
