import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFixtures, fixtureIds } from './fixture-workflows.js';
import { loadWorkflow } from '../src/adapters/declarative.js';
import {
  ADAPTER_LIST, AdapterUnavailableError, getAdapter, getAdapterReadiness,
} from '../src/adapters/registry.js';
import { createIsolatedCodexHome } from '../src/core/codex-home.js';
import { hashDir } from '../src/core/hash.js';
import { RunConfigSchema, type ArmId } from '../src/core/types.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { createStudioServer } from '../src/server/index.js';

vi.mock('../src/core/codex-home.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/codex-home.js')>(),
  createIsolatedCodexHome: vi.fn(() => { throw new Error('Unexpected execution'); }),
  sealIsolatedCodexHome: vi.fn(),
  openPrivateOutput: (file: string) => fs.openSync(file, 'a'),
}));
vi.mock('../src/core/git.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/git.js')>(),
  initRepoFromSeed: () => 'fixture',
  analyzeRepoDocsAndAnchors: () => ({}),
}));

let root: string;
let studio: BenchOrchestrator;
const trackId = 'fixture';
const config = (...arms: ArmId[]) => RunConfigSchema.parse({ trackId, arms, oracleEnabled: false });
const status = (id: ArmId) => getAdapterReadiness(root, getAdapter(id, studio.workflows.list()));
const local = (file: string) => path.join(root, file);
function write(file: string, data: string | object) {
  fs.mkdirSync(path.dirname(local(file)), { recursive: true });
  fs.writeFileSync(local(file), typeof data === 'string' ? data : JSON.stringify(data));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-readiness-'));
  for (const file of ['owner-adr.md', 'ticket.md', 'seed/code.ts', 'assert.mjs', 'fault.mjs']) {
    write(`tracks/${trackId}/${file}`, file === 'ticket.md' ? 'Update the example.' : '');
  }
  write('tracks/' + trackId + '/qa.json', [{
    id: 'entry', question: 'Where is the entry point?', semanticFacts: ['The entry point is code.ts.'], requireCitations: true,
  }]);
  write(`tracks/${trackId}/exam.json`, {
    schemaVersion: 1, trackId, trackVersion: '0.1.0', title: 'Fixture', kind: 'greenfield', language: 'TypeScript',
    verifyCommands: ['node --test'], testCommand: 'node --test',
    tasks: [{ id: 'task-01', order: 1, title: 'Example', file: 'ticket.md' }],
    graders: { assertionsScript: 'assert.mjs', faultsScript: 'fault.mjs', handoffQaFile: 'qa.json' },
  });
  studio = new BenchOrchestrator(root, local('tracks'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

// Dispatch directly to the request handler without opening a listening socket.
async function request(url: string, body?: object) {
  const { server } = createStudioServer(root, { orchestrator: studio });
  const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
    method: body ? 'POST' : 'GET', url, headers: { host: 'localhost', 'content-type': 'application/json' },
  });
  let statusCode = 0;
  let json: any;
  const res = {
    setHeader() { },
    writeHead(code: number) { statusCode = code; },
    end(data: string) { json = JSON.parse(data); },
  };
  await server.listeners('request')[0].call(server, req as IncomingMessage, res as unknown as ServerResponse);
  return { statusCode, json };
}


const alpha = 'fixture-alpha';
const dir = 'workflows/custom/' + alpha;
const snapshot = (id: string) => 'runs/' + id + '/workflows/' + alpha;
describe('offline workflow readiness', () => {
  it('lists and launches only the control when the catalog is empty', async () => {
    const { statusCode, json } = await request('/api/adapters');
    expect(statusCode).toBe(200);
    expect(json.adapters).toMatchObject([{ id: 'agent-default', vendor: { ready: true, digestMatched: null } }]);
    expect(studio.createRun(config('agent-default')).status).toBe('created');
    expect(fs.existsSync(local('workflows'))).toBe(false);
  });
  it('rejects an unregistered selection before opening a run or home', async () => {
    const selected = config('agent-default', alpha);
    expect(() => studio.createRun(selected)).toThrow(AdapterUnavailableError);
    const { statusCode, json } = await request('/api/runs', selected);
    expect(statusCode).toBe(400);
    expect(JSON.stringify(json)).toMatch(/fixture-alpha/);
    expect(fs.readdirSync(studio.store.runsRoot)).toEqual([]);
    expect(createIsolatedCodexHome).not.toHaveBeenCalled();
  });
  it('discovers locally installed packages without adding built-ins', () => {
    installFixtures(root, fixtureIds.filter(id => id !== 'fixture-cli'));
    expect(ADAPTER_LIST.map(a => a.id)).toEqual(['agent-default']);
    expect(studio.adapters()).toHaveLength(4);
    expect(studio.adapters().every(a => status(a.id).ready)).toBe(true);
  });
  it.each(['displayName', 'pin'] as const)('enforces the pinned %s against the canonical manifest', field => {
    installFixtures(root, [alpha, 'fixture-beta']);
    const data = JSON.parse(fs.readFileSync(local(dir + '/workflow.json'), 'utf8'));
    write(dir + '/workflow.json', { ...data, [field]: 'd'.repeat(64) });
    expect(status(alpha).ready).toBe(false);
    expect(status('fixture-beta').ready).toBe(true);
    expect(() => studio.createRun(config(alpha))).toThrow(/unavailable/);
    expect(fs.readdirSync(studio.store.runsRoot)).toEqual([]);
  });
  it('fails closed on malformed metadata and keeps the control available', () => {
    installFixtures(root, [alpha]);
    write(dir + '/workflow.json', 'broken');
    expect(() => status(alpha)).toThrow(AdapterUnavailableError);
    expect(status('agent-default').ready).toBe(true);
  });
  it('requires a verified package and a binding before a CLI workflow becomes ready', () => {
    installFixtures(root);
    const command = local('tool-input/setup-demo');
    expect(status('fixture-cli').reasonCode).toBe('unchecked');
    fs.chmodSync(command, 0o600);
    expect(status('fixture-cli').failedChecks).toMatchObject([{ reason: 'not_executable' }, { reason: 'not_executable' }, { reason: 'not_executable' }]);
    fs.unlinkSync(command);
    expect(status('fixture-cli').missingTools).toMatchObject([{ id: 'setup-demo', reason: 'required_file' }]);
  });
  it('rejects a redirected asset and a linked package directory', () => {
    installFixtures(root, [alpha]);
    const before = loadWorkflow(local(dir), 'custom');
    fs.renameSync(local(dir + '/guide.md'), local('original.md'));
    fs.symlinkSync(local('original.md'), local(dir + '/guide.md'));
    expect(getAdapterReadiness(root, before).ready).toBe(false);
    fs.renameSync(local(dir), local('another'));
    fs.symlinkSync(local('another'), local(dir));
    expect(() => status(alpha)).toThrow(AdapterUnavailableError);
  });
  it('detects a changed package on GET and a missing snapshot before execution', async () => {
    installFixtures(root, [alpha]);
    const run = studio.createRun(config(alpha));
    write(dir + '/guide.md', 'changed');
    const { json } = await request('/api/adapters');
    expect(json.adapters.map((a: any) => a.vendor.ready)).toEqual([true, false]);
    fs.unlinkSync(local(snapshot(run.runId) + '/guide.md'));
    await expect(studio.executeRun(run.runId)).rejects.toThrow(AdapterUnavailableError);
    expect(createIsolatedCodexHome).not.toHaveBeenCalled();
    expect(studio.store.loadState(run.runId)).toEqual(run);
  });
  it('checks the immutable run copy again before provisioning', async () => {
    installFixtures(root, [alpha]);
    const run = studio.createRun({ ...config(alpha), skipGate: true });
    vi.mocked(createIsolatedCodexHome).mockImplementationOnce(({ targetDir }) => {
      write(snapshot(run.runId) + '/guide.md', 'changed after preflight');
      return { codexHomeDir: targetDir, providerName: 'fixture', authLinked: false, skipHostSkillDiscovery: true };
    });
    const result = await studio.executeRun(run.runId, { autoGrade: false });
    expect(result.arms[alpha].error).toMatch(/unavailable|snapshot/);
    expect(fs.existsSync(path.join(run.arms[alpha].repoDir, '.guides/alpha.md'))).toBe(false);
  });
  it('rejects retry before resetting evidence or opening an isolated home', async () => {
    installFixtures(root, [alpha]);
    const state = studio.createRun(config(alpha, 'agent-default'));
    state.status = 'failed'; state.gateStatus = 'PASS'; state.arms[alpha].status = 'failed';
    studio.store.saveState(state);
    const evidence = 'runs/' + state.runId + '/arms/' + alpha + '/keep.txt';
    write(evidence, 'preserved');
    fs.unlinkSync(local(snapshot(state.runId) + '/workflow.json'));
    const { statusCode, json } = await request('/api/runs/' + state.runId + '/retry', { armId: alpha });
    expect(statusCode).toBe(400);
    expect(json.error).toMatch(/unavailable/);
    expect(createIsolatedCodexHome).not.toHaveBeenCalled();
    expect(fs.readFileSync(local(evidence), 'utf8')).toBe('preserved');
    expect(studio.store.loadState(state.runId)).toEqual(state);
  });
  it('lists all five statuses read-only and suppresses untrusted package paths and tokens', async () => {
    installFixtures(root);
    const before = hashDir(local('workflows'));
    const { json } = await request('/api/adapters');
    expect(json.adapters).toHaveLength(5);
    expect(JSON.stringify(json)).not.toContain(root);
    expect(hashDir(local('workflows'))).toBe(before);
    write(dir + '/guide.md', 'Bearer not-a-real-provider-key-9999999999999');
    const second = await request('/api/adapters');
    expect(JSON.stringify(second.json)).not.toContain('not-a-real-provider-key');
    expect(second.json.adapters.some((a: any) => a.id === alpha && a.vendor.ready)).toBe(false);
  });
});
