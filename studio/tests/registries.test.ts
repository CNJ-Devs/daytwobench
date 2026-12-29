import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArmIdSchema, ExamManifestSchema } from '../src/core/types.js';
import { resolveCatalogTrack, importTrack, catalogTracks } from '../src/core/catalog.js';
import { embeddedCredential } from '../src/core/patterns.js';
import { setId } from '../src/core/catalog-schema.js';
import { redactSecrets } from '../src/core/codex-home.js';
import { SetEditor } from '../src/core/set-editor.js';
import { directoryPack, importPack } from '../src/core/packs.js';
import { loadWorkflow, pinWorkflow, WorkflowStore } from '../src/adapters/declarative.js';
import { runAdapter } from '../src/adapters/registry.js';
import { createStudioServer } from '../src/server/index.js';
import { hashDir } from '../src/core/hash.js';
import { Overrides } from '../src/core/overrides.js';
import { loadExamManifest } from '../src/gate/exam-gate.js';
import { makeTrack, runInput, ScriptedCodex, write } from './bench-fixture.js';

let root: string;
const example = path.resolve('workflows/example');
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const encode = (value: string) => Buffer.from(value).toString('base64');
const servers: Server[] = [];
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-registry-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});
async function serve() {
  const { server } = createStudioServer(root, { orchestrator: new ScriptedCodex().studio(root) });
  servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/';
  return (url: string, data?: unknown, method = 'POST', headers: Record<string, string> = {}) => fetch(base + url,
    data === undefined ? {} : { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });
}
function copiedSet(id = 'new-set') {
  const source = makeTrack(path.join(root, 'source'));
  const file = path.join(source, 'exam.json');
  const manifest = { ...json(file), trackId: id, displayName: 'Ledger', subtitle: 'A small ledger',
    i18n: { ja: { displayName: 'Ledger JP', subtitle: 'Ledger fixture' } } };
  write(file, JSON.stringify(manifest));
  return { source, file, manifest };
}
function zipDirectory(source: string) {
  return execFileSync('python3', ['-I', '-B', '-c', `
import pathlib, io, zipfile, sys
buf = io.BytesIO()
source = pathlib.Path(sys.argv[1])
with zipfile.ZipFile(buf, 'w') as z:
    for f in source.rglob('*'):
        if f.is_file() or not any(f.iterdir()): z.write(f, 'archive/' + f.relative_to(source).as_posix())
sys.stdout.buffer.write(buf.getvalue())
`, source]).toString('base64');
}

function zipped(pathname: string, kind = 'regular') {
  return execFileSync('python3', ['-I', '-B', '-c', `
from io import BytesIO
from zipfile import ZipFile, ZipInfo
import sys, stat
data = BytesIO()
with ZipFile(data, 'w') as out:
    info = ZipInfo(sys.argv[1])
    if sys.argv[2] == 'link': info.external_attr = (stat.S_IFLNK | 0o777) << 16
    out.writestr(info, '{}')
sys.stdout.buffer.write(data.getvalue())
`, pathname, kind]).toString('base64');
}

describe('declarative workflow registration and frozen runs', () => {
  it.each(['x', '9_team-2', 'a'.repeat(64)])('accepts safe arm %s', id => expect(ArmIdSchema.parse(id)).toBe(id));
  it.each(['', '-dev', '_hidden', 'A', '../x', 'x/y', 'a'.repeat(65)])('rejects unsafe arm %s', id =>
    expect(ArmIdSchema.safeParse(id).success).toBe(false));
  it('verifies the published example and detects a changed file in a read-only external registry', () => {
    const target = path.join(root, 'external/example');
    fs.cpSync(example, target, { recursive: true });
    const pin = json(path.join(target, 'workflow.json')).pin;
    expect(pinWorkflow(target)).toBe(pin);
    const store = new WorkflowStore(root, path.dirname(target));
    expect(store.list()[0].getMetadata()).toMatchObject({ digest: pin, ready: true });
    expect(() => store.delete('example')).toThrow();
    write(path.join(target, 'assets/guide.md'), 'Unexpected change');
    expect(store.list()[0].getMetadata().ready).toBe(false);
    expect(() => loadWorkflow(target, 'external', '0'.repeat(64))).toThrow();
  });
  it('edits, re-pins and deletes a local workflow without changing live task inputs or Forge receipts', async () => {
    makeTrack(root);
    const fake = new ScriptedCodex();
    const studio = fake.studio(root);
    const saved = await studio.workflows.create({ path: example });
    const { id, assets: _, pin, ...fields } = saved;
    await expect(studio.workflows.create({ path: example })).rejects.toThrow(/already/);
    const changed = studio.workflows.update(id, { ...fields, displayName: 'Local notes' });
    expect(changed.pin).not.toBe(pin);
    expect(() => studio.workflows.update(id, { ...fields, pin })).toThrow();
    const state = studio.createRun({ ...runInput, arms: [id] });
    const dir = studio.store.runDir(state.runId);
    expect(state.workflowPins?.[id]).toBe(changed.pin);
    studio.workflows.delete(id);
    expect(studio.workflows.list()).toHaveLength(0);
    const finished = await studio.executeRun(state.runId);
    expect(finished.status, finished.error ?? '').toBe('completed');
    expect(finished.arms[id].displayName).toBe('Local notes');
    expect(fake.calls.some(c => c.prompt.includes('review notes guide for task-01'))).toBe(true);
    expect(fs.readFileSync(path.join(finished.arms[id].repoDir, '.agents/skills/review-notes/guide.md'), 'utf8')).toContain('Review notes');
    const report = json(path.join(dir, 'verdict/results.json'));
    expect(report.arms[id].forge).toMatchObject({ valid: true, mergedPrs: 1, autoClosed: { passed: 1 } });
    expect(report.audit.status).toBe('PASS');
    write(path.join(dir, 'workflows/example/assets/guide.md'), 'Corrupt snapshot');
    expect(() => runAdapter(id, dir, state.workflowPins)).toThrow();
  });
  it('rejects a bad pin, reserved names, hidden links and overlapping or escaping mounts', async () => {
    const target = path.join(root, 'scratch');
    fs.cpSync(example, target, { recursive: true });
    const file = path.join(target, 'workflow.json');
    const definition = json(file);
    const store = new WorkflowStore(root);
    for (const patch of [{ id: 'agent-default' }, { id: 'unsafe/arm' }, { pin: 'a'.repeat(64) },
      { description: 'Bearer ' + 'a1b2c3d4e5f6g7h8i9j0' }, ...['.git/config', '../source', '.codex-home/config.toml', '/tmp/out']
        .map(mount => ({ assets: [{ source: 'assets', mount }] }))]) {
      write(file, JSON.stringify({ ...definition, ...patch }));
      await expect(store.create({ path: target })).rejects.toThrow();
    }
    write(file, JSON.stringify(definition));
    fs.symlinkSync('guide.md', path.join(target, 'assets/link'));
    await expect(store.create({ path: target })).rejects.toThrow();
    expect(store.list()).toHaveLength(0);
    expect(() => store.delete('../victim')).toThrow();
  });
  it('checks origins and content types before handling registry writes and keeps local source paths private', async () => {
    const request = await serve();
    for (const [url, method] of [
      ['workflows/import', 'POST'], ['workflows/example', 'PUT'], ['workflows/example', 'DELETE'],
      ['tracks/import', 'POST'], ['models', 'POST'], ['models/example', 'DELETE'],
    ]) {
      expect((await request(url, {}, method, { Origin: 'https://invalid.example' })).status).toBe(403);
      expect((await request(url, {}, method, { 'Content-Type': 'text/plain' })).status).toBe(415);
    }
    expect((await request('workflows/import', { path: example })).status).toBe(201);
    const text = await (await request('workflows')).text();
    expect(text).not.toContain(root);
    expect(text).not.toContain(example);
    const item = JSON.parse(text).adapters.at(-1);
    expect(item).toMatchObject({ id: 'example', origin: 'custom', vendor: { ready: true } });
    const { pin: _p, id: _id, assets: _a, ...patch } = item.workflow;
    expect((await request('workflows/example', patch, 'PUT')).status).toBe(200);
    expect((await request('workflows/example', {}, 'DELETE')).status).toBe(200);
    expect((await request('workflows/agent-default', {}, 'DELETE')).status).toBe(400);
    expect((await request('workflows/%2e%2e%2fsecret', {}, 'DELETE')).status).toBe(404);
  });
});

describe('catalog identity and visibility', () => {
  it('takes one visibility snapshot per response and refreshes it on the next request', async () => {
    const request = await serve();
    const overrides = new Overrides(root);
    overrides.set('profile', 'strict-po', true);
    const reads = vi.spyOn(Overrides.prototype, 'list');
    const first = await (await request('profiles')).json();
    expect(first.profiles.map((p: { id: string }) => p.id)).not.toContain('strict-po');
    expect(reads).toHaveBeenCalledTimes(1);
    overrides.restore('profile', 'strict-po');
    reads.mockClear();
    const second = await (await request('profiles')).json();
    expect(second.profiles.map((p: { id: string }) => p.id)).toContain('strict-po');
    expect(reads).toHaveBeenCalledTimes(1);
    for (const route of ['adapters', 'models', 'tracks']) {
      reads.mockClear();
      expect((await request(route)).status).toBe(200);
      expect(reads).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['invalid manifest', 'file', 'link'])('does not present a custom set shadowed by a mounted %s', async kind => {
    const { source, manifest } = copiedSet();
    const tracks = path.join(root, 'tracks');
    const request = await serve();
    await importTrack(root, tracks, { path: source });
    const mounted = path.join(tracks, manifest.trackId);
    const local = resolveCatalogTrack(root, tracks, manifest.trackId);
    expect(catalogTracks(root, tracks).map(t => t.trackId)).toEqual([manifest.trackId]);
    if (kind === 'file') write(mounted, 'invalid');
    else if (kind === 'link') fs.symlinkSync(local, mounted);
    else write(path.join(mounted, 'exam.json'), '{}');
    const valid = makeTrack(root);
    expect(catalogTracks(root, tracks).map(t => t.trackId)).toEqual([path.basename(valid)]);
    const result = await request('tracks');
    expect(result.status).toBe(200);
    expect((await result.json()).tracks).toMatchObject([{ trackId: path.basename(valid), custom: false }]);
    expect(hashDir(local)).toBe(hashDir(source));
  });

  it('refuses reading and replacing a draft whose directory no longer matches its manifest', async () => {
    const { source, manifest } = copiedSet();
    const tracks = path.join(root, 'tracks');
    const request = await serve();
    await importTrack(root, tracks, { path: source });
    const route = 'tracks/' + manifest.trackId;
    const draft = await (await request(route + '/draft')).json();
    expect(draft.trackId).toBe(manifest.trackId);
    const dir = resolveCatalogTrack(root, tracks, manifest.trackId);
    write(path.join(dir, 'exam.json'), JSON.stringify({ ...manifest, trackId: 'different-set' }));
    const before = hashDir(dir);
    expect((await request(route + '/draft')).status).toBe(400);
    expect((await request(route, { ...draft, title: 'Replacement', digest: before }, 'PUT')).status).toBe(400);
    expect((await request(route, {}, 'DELETE')).status).toBe(400);
    expect(hashDir(dir)).toBe(before);
  });
});

describe('evaluation set imports', () => {
  it('requires a track version in both schema formats and keeps localized metadata optional', () => {
    const mini = loadExamManifest('tracks/mini-oracle-ts');
    expect(mini.tasks).toHaveLength(3);
    for (const schemaVersion of [1, 2]) {
      expect(ExamManifestSchema.safeParse({ ...mini, schemaVersion, trackVersion: undefined }).success).toBe(false);
      expect(ExamManifestSchema.safeParse({ ...mini, schemaVersion, subtitle: undefined, displayName: undefined }).success).toBe(true);
      expect(ExamManifestSchema.safeParse({ ...mini, schemaVersion, i18n: { ja: { subtitle: 'Test' } } }).success).toBe(true);
      expect(ExamManifestSchema.safeParse({ ...mini, schemaVersion, i18n: { ja: { unknown: 'Test' } } }).success).toBe(false);
    }
    expect(directoryPack(path.resolve('tracks/mini-oracle-ts')).has('exam.json')).toBe(true);
  });
  it.each([undefined, '1.2.3+local'])('rejects invalid imported track version %j without saving or repairing the source', async trackVersion => {
    const { source, manifest, file } = copiedSet();
    write(file, JSON.stringify({ ...manifest, trackVersion }));
    const digest = hashDir(source);
    const tracks = path.join(root, 'tracks');
    await expect(importTrack(root, tracks, { path: source })).rejects.toThrow(/trackVersion/);
    expect(hashDir(source)).toBe(digest);
    expect(fs.existsSync(path.join(tracks, 'custom', manifest.trackId))).toBe(false);
    expect(catalogTracks(root, tracks)).toEqual([]);
  });
  it('checks an imported folder without executing its self-test or modifying the source', async () => {
    const { source, manifest, file } = copiedSet();
    manifest.graders.cleanupScript = 'cleanup.mjs';
    write(path.join(source, 'cleanup.mjs'), 'export function runCleanupCheck() { return { passed: true, findings: [] }; }');
    manifest.graders.cleanupSelfTestScript = 'selftest.mjs';
    write(path.join(source, 'selftest.mjs'), 'throw new Error("Must not be executed at import");');
    write(file, JSON.stringify(manifest));
    const digest = hashDir(source);
    const request = await serve();
    const response = await request('tracks/import', { path: source });
    expect(response.status, await response.clone().text()).toBe(201);
    expect((await response.json()).track.i18n.ja.displayName).toBe('Ledger JP');
    expect(hashDir(source)).toBe(digest);
    const tracksRoot = path.join(root, 'tracks');
    expect(catalogTracks(root, tracksRoot)).toHaveLength(1);
    expect(hashDir(resolveCatalogTrack(root, tracksRoot, manifest.trackId))).toBe(digest);
    expect((await request('tracks/import', { path: source })).status).toBe(409);
  });
  it('never deletes a custom set through its draft route', async () => {
    const { source, manifest } = copiedSet();
    const request = await serve();
    const route = 'tracks/' + manifest.trackId;
    expect((await request('tracks/import', { path: source })).status).toBe(201);
    const draft = await (await request(route + '/draft')).json();
    expect((await request(route + '/draft', draft, 'PUT')).status).toBe(200);
    expect.soft([404, 405]).toContain((await request(route + '/draft', {}, 'DELETE')).status);
    expect.soft((await request(route + '/draft')).status).toBe(200);
    expect.soft((await request(route, {}, 'DELETE')).status).toBe(200);
    expect(catalogTracks(root, path.join(root, 'tracks'))).toHaveLength(0);
  });

  it('rejects credential-shaped track prefixes while accepting embedded service names', () => {
    const token = 'sk-' + '0123456789abcd';
    expect.soft(embeddedCredential.test('api-' + token)).toBe(false);
    expect(embeddedCredential.test(token)).toBe(true);
    expect(redactSecrets(token)).toBe('[REDACTED]');
    for (const id of ['sk', 'SK', 'xoxb', 'ghp_', 'AKIA' + 'A'.repeat(16)]) {
      expect.soft(setId.safeParse(id).success, id).toBe(false);
    }
    for (const id of ['helpdesk', 'flask', 'api-sk']) expect(setId.parse(id)).toBe(id);
    const { manifest } = copiedSet();
    expect(ExamManifestSchema.safeParse({ ...manifest, trackId: 'sk' }).success).toBe(false);
  });

  it('keeps hyphenated run IDs intact while masking delimited service credentials', () => {
    for (const id of ['api-sk-2026-12-23T00-00-00-abcdef', 'helpdesk-2026-12-23T00-00-00-abcdef', 'api-ghp_fixture']) {
      expect.soft(redactSecrets(id)).toBe(id);
    }
    const token = 'sk-' + 'synthetic'.repeat(3);
    for (const input of [token, 'Bearer ' + token, 'api_key="' + token + '"', '(' + token + ')', 'key:' + token, 'ghp_synthetic']) {
      expect(redactSecrets(input)).toContain('[REDACTED]');
      expect(redactSecrets(input)).not.toContain('synthetic');
    }
  });

  it('accepts an optional boolean executable marker on individual JSON uploads', async () => {
    const { source, manifest } = copiedSet();
    const files = [...directoryPack(source)].map(([path, data]) => ({ path, data: data.toString('base64') }));
    const script = { path: 'seed/check.sh', data: encode('#!/bin/sh\nexit 0\n'), executable: true };
    const request = await serve();
    expect((await request('tracks/import', { files: [...files, { ...script, executable: 1 }] })).status).toBe(400);
    expect((await request('tracks/import', { files: [...files, script] })).status).toBe(201);
    const dir = resolveCatalogTrack(root, path.join(root, 'tracks'), manifest.trackId);
    expect(fs.statSync(path.join(dir, script.path)).mode & 0o7777).toBe(0o700);
    expect(fs.statSync(path.join(dir, 'exam.json')).mode & 0o7777).toBe(0o600);
  });

  it.each(['helpdesk', 'flask', 'api-sk'])('preserves %s run IDs while redacting standalone service tokens', async trackId => {
    const { source } = copiedSet(trackId);
    await importTrack(root, path.join(root, 'tracks'), { path: source });
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun({ ...runInput, trackId });
    state.error = 'Failed with sk-' + 'synthetic'.repeat(3);
    studio.store.saveState(state);
    expect(state.runId.startsWith(trackId + '-')).toBe(true);
    expect(studio.store.loadState(state.runId)).toMatchObject({ runId: state.runId, error: 'Failed with [REDACTED]' });
  });

  it.each(['directory', 'zip'])('preserves private executable modes through %s import, cloning and editing', async kind => {
    const { source, manifest } = copiedSet();
    const tracks = path.join(root, 'tracks');
    const script = 'seed/bin/check.sh';
    write(path.join(source, script), '#!/bin/sh\nprintf checked\n');
    fs.chmodSync(path.join(source, script), kind === 'zip' ? 0o700 : 0o755);
    fs.chmodSync(path.join(source, 'seed/ledger.mjs'), 0o666);
    const check = (id: string) => {
      const dir = resolveCatalogTrack(root, tracks, id);
      expect(fs.statSync(path.join(dir, script)).mode & 0o7777).toBe(0o700);
      expect(fs.statSync(path.join(dir, 'seed/ledger.mjs')).mode & 0o7777).toBe(0o600);
      expect(execFileSync('./bin/check.sh', { cwd: path.join(dir, 'seed'), encoding: 'utf8' })).toBe('checked');
    };
    await importTrack(root, tracks, kind === 'zip' ? { zip: zipDirectory(source) } : { path: source });
    expect(hashDir(resolveCatalogTrack(root, tracks, manifest.trackId))).toBe(hashDir(source));
    check(manifest.trackId);
    const editor = new SetEditor(root, tracks);
    await editor.clone(manifest.trackId, 'copy');
    check('copy');
    await editor.write({ ...editor.read('copy'), title: 'Edited copy' }, 'copy');
    check('copy');
  });

  it('imports a folder upload and a ZIP with a single wrapper directory', async () => {
    const { source, manifest, file } = copiedSet();
    const dir = path.join(root, 'tracks');
    const files = [...directoryPack(source)].map(([name, bytes]) => ({ path: 'uploaded/' + name, data: bytes.toString('base64') }));
    expect((await importTrack(root, dir, { files })).trackId).toBe('new-set');
    write(file, JSON.stringify({ ...manifest, trackId: 'zip-set' }));
    const zip = zipDirectory(source);
    expect((await importTrack(root, dir, { zip })).trackId).toBe('zip-set');
    expect(catalogTracks(root, dir).map(entry => entry.trackId)).toEqual(['new-set', 'zip-set']);
  });
  it('rejects file and directory collisions before writing uploads in either order', () => {
    const entry = (path: string) => ({ path, data: encode('{}') });
    for (const names of [['FOO', 'foo/file.txt'], ['café', 'CAFE\u0301/dir/file'], ['EXAM.JSON/info', 'exam.json']]) {
      const files = names.includes('exam.json') ? names.map(entry) : [entry('exam.json'), ...names.map(entry)];
      expect(() => importPack({ files }, 'exam.json')).toThrow();
      expect(() => importPack({ files: [...files].reverse() }, 'exam.json')).toThrow();
    }
    const files = ['exam.json', 'a/file', 'a/other', 'a.txt', 'aa/file'].map(entry);
    expect([...importPack({ files }, 'exam.json').keys()]).toEqual(files.map(f => f.path));
  });

  it('blocks a leaking set, symlinked directories, hardlinks, ZIP traversal and hidden credentials', async () => {
    const { source } = copiedSet();
    write(path.join(source, 'tickets/1.md'), 'UNPUBLISHED_FIXTURE');
    const store = path.join(root, 'tracks');
    await expect(importTrack(root, store, { path: source })).rejects.toThrow(/preflight/);
    expect(catalogTracks(root, store)).toHaveLength(0);
    fs.symlinkSync(source, path.join(root, 'alias'));
    expect(() => importPack({ path: path.join(root, 'alias') }, 'exam.json')).toThrow();
    fs.linkSync(path.join(source, 'exam.json'), path.join(root, 'outside'));
    expect(() => directoryPack(source)).toThrow();
    for (const zip of [zipped('../exam.json'), zipped('exam.json', 'link'), zipped('/exam.json')]) {
      expect(() => importPack({ zip }, 'exam.json')).toThrow();
    }
    for (const [name, value] of [['.env', 'private'], ['auth.json', '{}'], ['../../victim', 'bytes'],
      ['link/../home', 'invalid'], ['data.txt', 'Bearer ' + 'a1b2c3d4e5f6g7h8i9j0'], ['data.txt', '/Users/example/private/key'],
      ['data.txt', 'sk-' + 'synthetic'.repeat(3)], ['extra.json', String.raw`{"file":"\u002fUsers\u002fexample\u002fwork"}`],
      ['extra.json', String.raw`{"key":"\u0073k-synthetic123456"}`], ['EXAM.JSON', 'duplicate']]) {
      expect(() => importPack({ files: [{ path: 'exam.json', data: encode('{}') }, { path: name, data: encode(value) }] }, 'exam.json')).toThrow();
    }
  });

  it('allows normal source code, prose, and route examples while blocking real credentials and host paths', () => {
    const files = [
      { path: 'exam.json', data: encode('{}') },
      { path: 'seed/parser.ts', data: encode('const token = tokens[current];\nconst cookie = "🍪";\nconst p = password;\npassword: c.env.PASSWORD;\nconst route = \'/users/:id\';') },
      { path: 'seed/routes.md', data: encode('GET /home/feed\nAuthorization: Bearer <token>\nLegacyIAM bearer token introspection middleware') },
    ];
    expect(importPack({ files }, 'exam.json').size).toBe(files.length);
    for (const bad of [
      'sk-' + 'synthetic123456',
      'Bearer ' + 'a1b2c3d4e5f6g7h8i9j0',
      '-----BEGIN PRIVATE KEY-----',
      '~/.ssh/id_ed25519',
      '/Users/example/work',
    ]) {
      expect(() => importPack({ files: [...files, { path: 'seed/bad.txt', data: encode(bad) }] }, 'exam.json')).toThrow();
    }
  });
});

it.each(['directory', 'zip'])('preserves verified empty seed directories in %s imports and staged copies', async kind => {
  const { source, manifest, file } = copiedSet();
  fs.rmSync(path.join(source, 'seed'), { recursive: true });
  fs.mkdirSync(path.join(source, 'blank/start'), { recursive: true });
  write(file, JSON.stringify({ ...manifest, kind: 'greenfield', seedDir: 'blank/start', protectedPaths: [],
    verifyCommands: ['node --version'], testCommand: 'node --version' }));
  const { selfTestTrack } = await import('../src/core/track-self-test.js');
  const checks = (await selfTestTrack(source)).checks;
  for (const id of ['exam_gate', 'seed_verification']) expect.soft(checks.find(c => c.id === id)?.status).toBe('PASS');
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, kind === 'zip' ? { zip: zipDirectory(source) } : { path: source });
  const editor = new SetEditor(root, tracks);
  await editor.clone(manifest.trackId, 'copy');
  await editor.write({ ...editor.read('copy'), title: 'New name' }, 'copy');
  expect(fs.readdirSync(path.join(resolveCatalogTrack(root, tracks, 'copy'), 'blank/start'))).toEqual([]);
});

it('retains epoch identity on a whole group rename even with duplicate titles', async () => {
  const source = makeTrack(path.join(root, 'source'), 3);
  const file = path.join(source, 'exam.json'), manifest = json(file);
  manifest.epochs = [{ id: 'first', title: 'Phase', taskIds: ['task-01'] },
    { id: 'second', title: 'Phase', taskIds: ['task-02', 'task-03'] }];
  write(file, JSON.stringify(manifest));
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  for (const task of draft.tasks.slice(1)) task.epoch = 'Renamed';
  const saved = await editor.write(draft, manifest.trackId);
  expect(saved.epochs?.map(e => e.id)).toEqual(['first', 'second']);
});

it('P2 review leaves imported verification command whitespace untouched', async () => {
  const { source, file, manifest } = copiedSet();
  manifest.verifyCommands = ['  node --check ledger.mjs\n'];
  write(file, JSON.stringify(manifest));
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  const saved = await editor.write({ ...draft, title: 'Clean title' }, draft.trackId);
  expect(saved.verifyCommands).toEqual(manifest.verifyCommands);
  await expect(editor.write({ ...editor.read(draft.trackId), verifyCommands: [' \n'] }, draft.trackId)).rejects.toThrow();
});

it('P2 review separates a stale appended epoch title after a group rename', async () => {
  const { source, manifest, file } = copiedSet();
  delete manifest.graders.assertionsScript;
  write(file, JSON.stringify(manifest));
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  const first = draft.tasks[0];
  draft.tasks.push({ ...first, id: 'task-02' });
  first.epoch = 'Renamed';
  const saved = await editor.write(draft, draft.trackId);
  expect(saved.epochs).toEqual([
    { id: 'phase-1', title: 'Renamed', taskIds: ['task-01'] },
    { id: expect.not.stringMatching(/^phase-1$/), title: 'Export', taskIds: ['task-02'] },
  ]);
});

it('P2 review accepts valid large drafts for creation and updates only on track routes', async () => {
  const request = await serve();
  const { setTemplate } = await import('../src/core/catalog-schema.js');
  const tasks = Array.from({ length: 9 }, (_, i) => ({ id: 'task-0' + (i + 1), title: 'Ticket ' + i, ticket: 'word\n'.repeat(49000) }));
  const draft = { ...setTemplate, tasks };
  expect(Buffer.byteLength(JSON.stringify(draft))).toBeGreaterThan(2 * 1024 * 1024);
  const created = await request('tracks', draft);
  expect(created.status).toBe(201);
  const id = 'tracks/' + draft.trackId;
  const update = await request(id, { ...draft, title: 'Updated' }, 'PUT');
  expect(update.status).toBe(200);
  expect((await (await request(id + '/draft')).json()).tasks).toMatchObject(tasks);
  expect(await (await request('runs', draft)).json()).toMatchObject({ code: 'error.body' });
  const hugeView = await request('aggregate', { ...draft, knowledge: 'a'.repeat(12 * 1024 * 1024) });
  expect(hugeView.status).toBe(413);
  expect(await hugeView.json()).toMatchObject({ code: 'error.body' });
  const tooLarge = await request('tracks', { ...draft, knowledge: 'a'.repeat(32 * 1024 * 1024) });
  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.json()).toMatchObject({ code: 'error.body' });
}, 60000);

it('reserves retained epoch IDs before a new task reuses an old display title', async () => {
  const { source, manifest, file } = copiedSet(), tracks = path.join(root, 'tracks');
  delete manifest.graders.assertionsScript;
  write(file, JSON.stringify(manifest));
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  const first = draft.tasks[0];
  draft.tasks.unshift({ ...first, id: 'task-02' });
  first.epoch = 'Renamed';
  const saved = await editor.write(draft, draft.trackId);
  expect(saved.epochs).toEqual([
    { id: expect.not.stringMatching(/^phase-1$/), title: 'Export', taskIds: ['task-02'] },
    { id: 'phase-1', title: 'Renamed', taskIds: ['task-01'] },
  ]);
});

it('permits bounded wire escaping while retaining the decoded draft limit', async () => {
  const request = await serve();
  const { setTemplate } = await import('../src/core/catalog-schema.js');
  const tasks = Array.from({ length: 85 }, (_, i) => ({ id: 'task-' + String(i + 1).padStart(2, '0'),
    title: 'Ticket ' + i, ticket: 'x\n\n'.repeat(81000) }));
  const draft = { ...setTemplate, tasks };
  expect(Buffer.byteLength(JSON.stringify(draft))).toBeGreaterThan(32 * 1024 * 1024);
  expect((await request('tracks', draft)).status).toBe(201);
}, 60000);

it('retains a renamed epoch when the first draft member is new', async () => {
  const source = makeTrack(path.join(root, 'source'), 2);
  const file = path.join(source, 'exam.json'), manifest = json(file);
  delete manifest.graders.assertionsScript;
  manifest.epochs[0].id = 'phase-a';
  manifest.epochs[1].id = 'phase-b';
  write(file, JSON.stringify(manifest));
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  draft.tasks[0].epoch = 'Revised';
  draft.tasks.unshift({ ...draft.tasks[0], id: 'task-03', title: 'New', ticket: 'New request', epochId: undefined });
  const saved = await editor.write(draft, draft.trackId);
  expect(saved.epochs?.map(e => [e.id, e.taskIds])).toEqual([
    ['phase-a', ['task-03', 'task-01']], ['phase-b', ['task-02']],
  ]);
});

it('preserves editable ticket routes through draft download and save', async () => {
  const { source, manifest } = copiedSet();
  const ticket = 'Implement GET /home/feed for returning customers.';
  write(path.join(source, manifest.tasks[0].file), ticket);
  await importTrack(root, path.join(root, 'tracks'), { path: source });
  const request = await serve(), url = 'tracks/' + manifest.trackId + '/draft';
  const draft = await (await request(url)).json();
  expect.soft(draft.tasks[0].ticket).toBe(ticket);
  expect((await request(url, draft, 'PUT')).status).toBe(200);
  expect(new SetEditor(root, path.join(root, 'tracks')).read(manifest.trackId).tasks[0].ticket).toBe(ticket);
});

it('refuses to round-trip invalid UTF-8 in editable tickets', async () => {
  const { source, manifest } = copiedSet();
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  const file = path.join(resolveCatalogTrack(root, tracks, manifest.trackId), manifest.tasks[0].file);
  const bytes = Buffer.from([65, 233, 66]);
  fs.writeFileSync(file, bytes);
  expect.soft(() => editor.read(manifest.trackId)).toThrow(/UTF-8/);
  await expect.soft(editor.write({ ...draft, digest: hashDir(path.dirname(path.dirname(file))) }, manifest.trackId)).rejects.toThrow(/UTF-8/);
  expect(fs.readFileSync(file)).toEqual(bytes);
});

it('appends a new task to the adjacent same-title epoch', async () => {
  const source = makeTrack(path.join(root, 'source'), 2);
  const file = path.join(source, 'exam.json'), manifest = json(file);
  delete manifest.graders.assertionsScript;
  manifest.epochs[1].title = manifest.epochs[0].title;
  write(file, JSON.stringify(manifest));
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  draft.tasks.push({ ...draft.tasks[1], id: 'task-03', epochId: undefined });
  const saved = await editor.write(draft, manifest.trackId);
  expect(saved.epochs?.map(e => e.taskIds)).toEqual([['task-01'], ['task-02', 'task-03']]);
});

it('rejects nonempty catalog DELETE payloads before removing records', async () => {
  const request = await serve();
  expect((await request('workflows/import', { path: example })).status).toBe(201);
  expect.soft((await request('workflows/example', { dryRun: true }, 'DELETE')).status).toBe(400);
  expect((await request('workflows/example', {}, 'DELETE')).status).toBe(200);
});

it('checks the workflow edit pin before applying an older draft', async () => {
  const request = await serve();
  expect((await request('workflows/import', { path: example })).status).toBe(201);
  const workflow = (await (await request('workflows')).json()).adapters.at(-1).workflow;
  const { pin, id, assets: _assets, ...body } = workflow;
  const url = 'workflows/' + id;
  expect((await request(url, { ...body, displayName: 'New' }, 'PUT')).status).toBe(200);
  expect.soft((await request(url, { ...body, expectedPin: pin }, 'PUT')).status).toBe(409);
  const updated = (await (await request('workflows')).json()).adapters.at(-1).workflow;
  expect(updated.displayName).toBe('New');
  expect((await request(url, { ...body, expectedPin: updated.pin }, 'PUT')).status).toBe(200);
});

it('keeps private-looking keys in a validated HTTP parameter schema only', async () => {
  const request = await serve();
  const props = { threadId: { type: 'string', default: 'preferred' } };
  const record = { id: 'loopback-model', displayName: 'Local', runner: 'http-adapter', endpoint: 'http://127.0.0.1:4313/chat',
    paramsSchema: { type: 'object', properties: props } };
  expect((await request('models', record)).status).toBe(201);
  const catalog = await (await request('models')).json();
  expect(catalog.models.find((m: { id: string }) => m.id === record.id).paramsSchema.properties).toEqual(props);
  const { publicOutput } = await import('../src/core/public-output.js');
  expect(publicOutput({ threadId: 'private', properties: { threadId: 'private' } }, root)).toEqual({ properties: {} });
});

it('removes empty pinned workflow directories only after validating the complete package', async () => {
  const store = new WorkflowStore(root);
  const record = await store.create({ path: example });
  const folder = path.join(root, 'workflows/custom', record.id);
  fs.mkdirSync(path.join(folder, 'spare/subfolder'), { recursive: true });
  const unsafe = path.join(folder, 'spare/subfolder/link');
  fs.symlinkSync(example, unsafe);
  expect(() => store.delete(record.id)).toThrow();
  expect(fs.existsSync(path.join(folder, 'workflow.json'))).toBe(true);
  expect(fs.existsSync(path.join(folder, 'assets/guide.md'))).toBe(true);
  fs.unlinkSync(unsafe);
  store.delete(record.id);
  expect(fs.existsSync(folder)).toBe(false);
});

it('round trips public parser examples through a draft while masking credentials', async () => {
  const source = makeTrack(root), id = 'parser-demo';
  const ticket = 'Use token = 42 in the parser example.';
  write(path.join(source, 'tickets/1.md'), ticket);
  const editor = new SetEditor(root, path.join(root, 'tracks'));
  await editor.clone(runInput.trackId, id);
  const request = await serve(), url = 'tracks/' + id + '/draft';
  const draft = await (await request(url)).json();
  expect.soft(draft.tasks[0].ticket).toBe(ticket);
  expect.soft((await request(url, { ...draft, title: 'New title' }, 'PUT')).status).toBe(200);
  expect.soft(editor.read(id).tasks[0].ticket).toBe(ticket);
  const { rememberSecret } = await import('../src/core/codex-home.js');
  const secret = 'synthetic-provider-receipt';
  rememberSecret(secret);
  vi.spyOn(SetEditor.prototype, 'read').mockReturnValue({ ...draft, knowledge: [secret, 'sk-sample', 'Bearer sample'].join(' ') });
  expect((await (await request(url)).json()).knowledge).toBe('[REDACTED] [REDACTED] Bearer [REDACTED]');
});

it('bounds the combined node count including implicit package directories', () => {
  const entries = Array.from({ length: 1365 }, (_, i) => ({ path: 'd' + i + '/sub/file', data: '' }));
  const files = [{ path: 'exam.json', data: encode('{}') }, ...entries];
  expect(importPack({ files }, 'exam.json').size).toBe(files.length);
  expect(() => importPack({ files: [...files, { path: 'd0/sub/extra', data: '' }] }, 'exam.json')).toThrow();
});

it.each(['', '/draft'])('preserves public Bearer prose and masked draft bytes on PUT %s', async suffix => {
  const source = makeTrack(root), id = 'auth-guide';
  const prose = 'Use Bearer authentication for requests. Send a Bearer token in each header.';
  const value = 'Bearer aB1234.cD-456';
  write(path.join(source, 'tickets/1.md'), prose + '\n' + value);
  write(path.join(source, 'owner-brief.md'), value);
  const editor = new SetEditor(root, path.join(root, 'tracks'));
  await editor.clone(runInput.trackId, id);
  const request = await serve(), url = 'tracks/' + id;
  const draft = await (await request(url + '/draft')).json();
  expect.soft(draft.tasks[0].ticket).toBe(prose + '\nBearer [REDACTED]');
  expect(draft.knowledge).toBe('Bearer [REDACTED]');
  const res = await request(url + suffix, { ...draft, title: 'Updated guide' }, 'PUT');
  expect(res.status).toBe(200);
  const saved = editor.read(id);
  expect.soft(saved.tasks[0].ticket).toBe(prose + '\n' + value);
  expect(saved.knowledge).toBe(value);
});

it('rejects a draft snapshot changed while reading the package', async () => {
  const { source, manifest } = copiedSet();
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks);
  const packs = await import('../src/core/packs.js');
  const read = packs.directoryPack;
  vi.spyOn(packs, 'directoryPack').mockImplementationOnce((dir, ...args) => {
    const bytes = read(dir, ...args);
    fs.appendFileSync(path.join(dir, 'exam.json'), '\n');
    return bytes;
  });
  expect(() => editor.read(manifest.trackId)).toThrow(expect.objectContaining({ status: 409, code: 'set_changed' }));
});

it('repairs an overlong legacy set description without relaxing new drafts', async () => {
  const { source, manifest, file } = copiedSet();
  write(file, JSON.stringify({ ...manifest, description: 'a'.repeat(4100) }));
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  await expect(editor.write({ ...draft, trackId: 'new-copy' })).rejects.toThrow();
  await expect(editor.write({ ...draft, description: draft.description + 'x' }, draft.trackId)).rejects.toThrow();
  const saved = await editor.write({ ...draft, description: 'Short' }, draft.trackId);
  expect(saved.description).toBe('Short');
});

it('requires confirmation for edits referenced by a terminal run on both routes', async () => {
  const { source, manifest } = copiedSet();
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun({ ...runInput, trackId: manifest.trackId });
  run.status = 'failed';
  studio.store.saveState(run);
  const send = await serve();
  const route = 'tracks/' + manifest.trackId;
  const draft = await (await send(route + '/draft')).json();
  expect.soft(draft.referenced).toBe(true);
  const edit = { ...draft, title: 'New title', referenced: false };
  for (const target of [route, route + '/draft']) {
    const response = await send(target, edit, 'PUT');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'set_referenced' });
  }
  expect((await send(route, { ...edit, allowOverwriteReferenced: true }, 'PUT')).status).toBe(200);
});

it('rejects stale seed modes when saving a reviewed draft', async () => {
  const { source, manifest } = copiedSet();
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  const { customRoot } = await import('../src/core/catalog.js');
  const seed = path.join(customRoot(root), manifest.trackId, 'seed/ledger.mjs');
  fs.chmodSync(seed, 0o755);
  await expect(editor.write({ ...draft, title: 'Edited' }, manifest.trackId)).rejects.toMatchObject({ code: 'set_changed' });
  expect(fs.statSync(seed).mode & 0o100).toBeTruthy();
});

it.each(['wide', 'many'])('retains imported read-only %s commands while editing another field', async kind => {
  const { source, manifest, file } = copiedSet();
  const verifyCommands = kind === 'wide' ? ['echo ' + 'x'.repeat(512)] : Array.from({ length: 65 }, (_, i) => 'echo ' + i);
  write(file, JSON.stringify({ ...manifest, verifyCommands }));
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  await editor.write({ ...draft, title: 'Edited' }, manifest.trackId);
  expect(editor.read(manifest.trackId)).toMatchObject({ title: 'Edited', verifyCommands });
  await expect(editor.write({ ...editor.read(manifest.trackId), verifyCommands: ['echo changed'] }, manifest.trackId)).rejects.toThrow();
});

it('retains a declared blank knowledge file on an unrelated edit', async () => {
  const { source, manifest } = copiedSet();
  const tracks = path.join(root, 'tracks');
  write(path.join(source, 'owner-brief.md'), '  \n');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  const result = await editor.write({ ...draft, title: 'Edited' }, manifest.trackId);
  expect(result.ownerKnowledgeFile).toBe('owner-brief.md');
  expect(editor.read(manifest.trackId).knowledge).toBe('  \n');
});

async function importedRevision() {
  const { source, manifest } = copiedSet();
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const { customRoot } = await import('../src/core/catalog.js');
  const dir = path.join(customRoot(root), manifest.trackId);
  const change = () => write(path.join(dir, 'exam.json'), JSON.stringify({ ...manifest, title: 'Concurrent edit' }));
  return { dir, tracks, id: manifest.trackId, change };
}

it('does not bind a stale draft title to a fresh revision', async () => {
  const { id, tracks, change } = await importedRevision();
  const gate = await import('../src/gate/exam-gate.js');
  const load = gate.loadExamManifest;
  const reading = vi.spyOn(gate, 'loadExamManifest').mockImplementationOnce((...args) => {
    const manifest = load(...args);
    change();
    return manifest;
  });
  try { expect(() => new SetEditor(root, tracks).read(id)).toThrow(/changed/); }
  finally { reading.mockRestore(); }
});

it('checks reviewed seed identity on set deletion', async () => {
  const { dir, id, tracks } = await importedRevision();
  const draft = new SetEditor(root, tracks).read(id);
  fs.chmodSync(path.join(dir, 'seed/ledger.mjs'), 0o755);
  const send = await serve();
  const response = await send('tracks/' + id, { expectedDigest: draft.digest, expectedSeedIdentity: draft.seedIdentity }, 'DELETE');
  expect(response.status).toBe(409);
  expect(fs.existsSync(dir)).toBe(true);
});

it.each(['save', 'remove'])('rechecks a revision after scanning run references during %s', async action => {
  const { tracks, id, change, dir } = await importedRevision();
  const draft = new SetEditor(root, tracks).read(id);
  const editor = new SetEditor(root, tracks, () => false, () => { change(); return false; });
  if (action === 'save') await expect(editor.write({ ...draft, title: 'Local' }, id)).rejects.toMatchObject({ code: 'set_changed' });
  else expect(() => editor.remove(id, draft.digest)).toThrow(/changed/);
  expect(loadExamManifest(dir).title).toBe('Concurrent edit');
});

it('reopens a concurrently published regular state without following unsafe replacements', () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun(runInput);
  const file = studio.store.statePath(state.runId);
  const open = fs.openSync;
  let attempts = 0, replaceAlways = false;
  const swap = vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
    if (name === file && (++attempts <= 2 || replaceAlways)) {
      fs.writeFileSync(file + '.next', JSON.stringify({ ...state, status: 'running' }));
      fs.renameSync(file + '.next', file);
    }
    return open(name, flags, mode);
  });
  expect.soft(studio.store.loadState(state.runId)?.status).toBe('running');
  expect.soft(attempts).toBe(3);
  replaceAlways = true;
  attempts = 0;
  expect(studio.store.loadState(state.runId)).toBeNull();
  expect.soft(attempts).toBe(4);
  swap.mockRestore();
  fs.renameSync(file, file + '.old');
  fs.symlinkSync(file + '.old', file);
  expect(studio.store.loadState(state.runId)).toBeNull();
});

it.each(['.run.lock', '.grading.lock', 'worker.json', 'unreadable'])(
  'protects set mutations when a run cannot be confirmed inactive using %s', async mode => {
    const { source, manifest } = copiedSet();
    await importTrack(root, path.join(root, 'tracks'), { path: source });
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun({ ...runInput, trackId: manifest.trackId });
    state.status = 'failed';
    studio.store.saveState(state);
    const send = await serve(), route = 'tracks/' + manifest.trackId;
    const draft = await (await send(route + '/draft')).json();
    const dir = studio.store.runDir(state.runId);
    if (mode === 'unreadable') write(studio.store.statePath(state.runId), '{');
    else if (mode === 'worker.json') {
      const { socketPath } = await import('../src/core/worker-channel.js');
      write(path.join(dir, mode), JSON.stringify({ pid: process.pid, socketPath: socketPath(root, state.runId),
        releaseId: 'v0.1.0-' + 'a'.repeat(16), startedAt: new Date().toISOString(), cancelToken: 'a'.repeat(64) }));
    } else write(path.join(dir, mode), String(process.pid));
    expect.soft(studio.hasActiveRuns()).toBe(true);
    const edit = { ...draft, title: 'Concurrent change', allowOverwriteReferenced: true };
    expect.soft((await send(route, edit, 'PUT')).status).toBe(409);
    expect.soft((await send(route, { allowDeleteReferenced: true }, 'DELETE')).status).toBe(409);
    expect((await send(route + '/draft')).status).toBe(200);
  });

it('moves an epoch boundary into the adjacent namesake', async () => {
  const source = makeTrack(path.join(root, 'source'), 3);
  const file = path.join(source, 'exam.json'), manifest = json(file);
  manifest.tasks.push({ id: 'task-04', order: 4, title: 'Audit totals', file: 'tickets/4.md' });
  write(path.join(source, 'tickets/4.md'), 'Audit monthly totals.');
  manifest.epochs = [{ id: 'first', title: 'A', taskIds: ['task-01'] },
    { id: 'middle', title: 'B', taskIds: ['task-02', 'task-03'] },
    { id: 'last', title: 'A', taskIds: ['task-04'] }];
  write(file, JSON.stringify(manifest));
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  draft.tasks[2].epoch = 'A';
  const saved = await editor.write(draft, manifest.trackId);
  expect(saved.epochs?.at(-1)).toMatchObject({ id: 'last', taskIds: ['task-03', 'task-04'] });
});

it.each([true, false])('retains separate renamed epochs with duplicate titles after deletion: %s', async remove => {
  const source = makeTrack(path.join(root, 'source'), 3);
  const file = path.join(source, 'exam.json'), manifest = json(file);
  delete manifest.graders.assertionsScript;
  manifest.epochs = remove ? [
    { id: 'first', title: 'A', taskIds: ['task-01', 'task-02'] },
    { id: 'last', title: 'A', taskIds: ['task-03'] },
  ] : [
    { id: 'first', title: 'A', taskIds: ['task-01'] },
    { id: 'middle', title: 'B', taskIds: ['task-02'] },
    { id: 'last', title: 'A', taskIds: ['task-03'] },
  ];
  write(file, JSON.stringify(manifest));
  const tracks = path.join(root, 'tracks');
  await importTrack(root, tracks, { path: source });
  const editor = new SetEditor(root, tracks), draft = editor.read(manifest.trackId);
  if (remove) draft.tasks.splice(1, 1);
  for (const task of draft.tasks) if (task.epoch === 'A') task.epoch = 'X';
  const saved = await editor.write(draft, manifest.trackId);
  expect(saved.epochs?.filter(e => e.title === 'X').map(e => e.id)).toEqual(['first', 'last']);
});

it('rejects workflow updates and drafts whose serialized manifest fails package validation', async () => {
  const { prepareWorkflowDraft } = await import('../src/adapters/declarative.js');
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const saved = await studio.workflows.create({ path: example });
  const { id, assets: _, pin, ...fields } = saved;
  const badCompat = { requiredCapabilities: ['Bearer ' + 'a1b2c3d4e5f6g7h8i9j0'] };
  expect(() => studio.workflows.update(id, { ...fields, compatibility: badCompat })).toThrow();
  expect(studio.workflows.list().map(w => w.id)).toContain(id);
  studio.workflows.delete(id);
  expect(studio.workflows.list()).toHaveLength(0);
  const draft = { ...fields, id: 'draft-bearer', assets: [], compatibility: badCompat };
  expect(() => prepareWorkflowDraft(draft)).toThrow();
});

describe('Cycle M web-server regression checks', () => {
  it('returns HTTP 409 importConflict for duplicate evaluation-set IDs across create, clone, and mounted import (CS P2-2)', async () => {
    const { createStudioServer } = await import('../src/server/index.js');
    const mounted = makeTrack(root);
    const tracks = path.join(root, 'tracks');
    const mountedId = json(path.join(mounted, 'exam.json')).trackId as string;

    const studio = new ScriptedCodex().studio(root, tracks);
    const { server } = createStudioServer(root, { orchestrator: studio, tracksDir: tracks, detached: false });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const postJson = (p: string, body: unknown) => fetch(base + p, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const draft = (trackId: string) => ({
      trackId, trackVersion: '0.1.0', title: 'Draft set', kind: 'greenfield', language: 'js',
      verifyCommands: ['echo ok'],
      tasks: [{ id: 'task-01', title: 'Task 1', ticket: '# Task 1\n\nImplement it.\n' }],
    });
    try {
      // Create a custom set first.
      const created = await postJson('/api/tracks', draft('custom-one'));
      expect(created.status).toBe(201);

      // Duplicate custom ID via POST /api/tracks -> 409 importConflict.
      const dupCustomCreate = await postJson('/api/tracks', draft('custom-one'));
      expect(dupCustomCreate.status).toBe(409);
      expect(await dupCustomCreate.json()).toMatchObject({ code: 'importConflict' });

      // Duplicate mounted ID via POST /api/tracks -> 409 importConflict.
      const dupMountedCreate = await postJson('/api/tracks', draft(mountedId));
      expect(dupMountedCreate.status).toBe(409);
      expect(await dupMountedCreate.json()).toMatchObject({ code: 'importConflict' });

      // Duplicate custom ID via POST /api/catalog/clone -> 409 importConflict.
      const dupCustomClone = await postJson('/api/catalog/clone', { kind: 'set', id: mountedId, newId: 'custom-one' });
      expect(dupCustomClone.status).toBe(409);
      expect(await dupCustomClone.json()).toMatchObject({ code: 'importConflict' });

      // Duplicate mounted ID via POST /api/catalog/clone -> 409 importConflict.
      const dupMountedClone = await postJson('/api/catalog/clone', { kind: 'set', id: 'custom-one', newId: mountedId });
      expect(dupMountedClone.status).toBe(409);
      expect(await dupMountedClone.json()).toMatchObject({ code: 'importConflict' });

      // Duplicate mounted ID via POST /api/tracks/import -> 409 importConflict.
      const dupMountedImport = await postJson('/api/tracks/import', { path: mounted });
      expect(dupMountedImport.status).toBe(409);
      expect(await dupMountedImport.json()).toMatchObject({ code: 'importConflict' });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('rejects non-contiguous duplicate epoch titles when renaming into an existing epoch name (S5 P2-1)', async () => {
    const source = makeTrack(path.join(root, 'source-epoch'), 3);
    const file = path.join(source, 'exam.json'), manifest = json(file);
    delete manifest.graders.assertionsScript;
    manifest.epochs = [
      { id: 'e1', title: 'Setup', taskIds: ['task-01'] },
      { id: 'e2', title: 'Core', taskIds: ['task-02'] },
      { id: 'e3', title: 'Polish', taskIds: ['task-03'] },
    ];
    write(file, JSON.stringify(manifest));
    const tracks = path.join(root, 'tracks');
    await importTrack(root, tracks, { path: source });
    const editor = new SetEditor(root, tracks);

    const renameLast = editor.read(manifest.trackId);
    renameLast.tasks[2].epoch = 'Setup';
    await expect(editor.write(renameLast, manifest.trackId)).rejects.toThrow(/contiguous/i);

    const renameFirst = editor.read(manifest.trackId);
    renameFirst.tasks[0].epoch = 'Polish';
    await expect(editor.write(renameFirst, manifest.trackId)).rejects.toThrow(/contiguous/i);
  });
});

describe('Cycle N web-server regression checks', () => {
  it('clears stale i18n displayName/subtitle overrides on clone and on metadata edits while preserving untouched locales (S5 P2-4)', async () => {
    const source = makeTrack(path.join(root, 'source-i18n'), 1);
    const file = path.join(source, 'exam.json'), manifest = json(file);
    manifest.displayName = 'Original Set';
    manifest.subtitle = 'Original Sub';
    manifest.i18n = {
      en: { displayName: 'Localized EN', subtitle: 'Localized EN Sub' },
      ja: { displayName: '日本語名', subtitle: '日本語サブ' },
    };
    write(file, JSON.stringify(manifest));
    const tracks = path.join(root, 'tracks');
    await importTrack(root, tracks, { path: source });
    const editor = new SetEditor(root, tracks);

    // Clone must strip stale i18n displayName/subtitle overrides so the cloned label shows.
    const cloned = await editor.clone(manifest.trackId, 'cloned-i18n');
    expect(cloned.displayName).toContain('cloned-i18n');
    expect(cloned.i18n).toBeUndefined();

    // Editing an unrelated field preserves i18n overrides.
    const untouched = editor.read(manifest.trackId);
    untouched.tasks[0].title = 'Updated first task';
    const preserved = await editor.write(untouched, manifest.trackId);
    expect(preserved.i18n?.ja?.displayName).toBe('日本語名');
    expect(preserved.i18n?.ja?.subtitle).toBe('日本語サブ');

    // Editing displayName clears only i18n.*.displayName, retaining subtitle.
    const editName = editor.read(manifest.trackId);
    editName.displayName = 'Renamed Set';
    const afterName = await editor.write(editName, manifest.trackId);
    expect(afterName.displayName).toBe('Renamed Set');
    expect(afterName.i18n?.en?.displayName).toBeUndefined();
    expect(afterName.i18n?.ja?.displayName).toBeUndefined();
    expect(afterName.i18n?.ja?.subtitle).toBe('日本語サブ');

    // Clearing subtitle clears remaining i18n.*.subtitle and deletes empty i18n.
    const clearSub = editor.read(manifest.trackId);
    delete clearSub.subtitle;
    const afterSub = await editor.write(clearSub, manifest.trackId);
    expect(afterSub.subtitle).toBeUndefined();
    expect(afterSub.i18n).toBeUndefined();
  });
});
