import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PROFILE_IDS, DEFAULT_PROFILE_ID, ProfileError, ProfileIdSchema,
  ProfileSchema, ProfileStore, type Profile,
} from '../src/core/profiles.js';

let tmp: string;
let root: string;
let directory: string;
let store: ProfileStore;
let clone: Profile;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-profiles-'));
  root = path.join(tmp, 'studio');
  directory = path.join(root, 'profiles', 'custom');
  store = new ProfileStore(root);
  clone = { ...store.get(DEFAULT_PROFILE_ID), id: 'my-copy', name: 'My copy' };
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function expectError(action: () => unknown, status?: number) {
  expect(action).toThrowError(expect.objectContaining({
    name: 'ProfileError', status: status ?? expect.any(Number),
  }));
}

describe('profile catalog', () => {
  it('loads three independent defaults from the application without creating studio data', () => {
    expect(DEFAULT_PROFILE_ID).toBe('strict-po');
    expect(BUILTIN_PROFILE_IDS).toEqual(['strict-po', 'busy-founder', 'collaborative-tl']);
    const profiles = store.list();
    expect(profiles.map(profile => profile.id)).toEqual(BUILTIN_PROFILE_IDS);
    expect(new Set(profiles.map(profile => profile.owner.personaPrompt)).size).toBe(3);
    for (const profile of profiles) {
      expect(profile.router).toMatchObject({ model: 'gpt-6-luna', reasoningEffort: 'low' });
      for (const intent of ['completed', 'needs_human_or_owner', 'needs_continue', 'needs_env_recovery']) {
        expect(profile.router.systemPrompt).toContain(intent);
      }
      expect(profile.router.systemPrompt).toMatch(/blind/i);
      expect(profile.owner).toMatchObject({ model: 'gpt-6.3-astra', reasoningEffort: 'medium' });
      for (const rule of ['never invent', 'escalate', 'code', 'unasked', 'exam hints']) {
        expect(profile.owner.noSpoilerRule.toLowerCase()).toContain(rule);
      }
      expect(profile.loopPolicy).toEqual({
        maxOuterTurns: 16, onCap: 'graceful_wrapup', maxEnvRecoveryNudges: 2, idleStallMinutes: 0,
      });
    }
    profiles[0].owner.personaPrompt = 'Changed in memory';
    expect(store.get(DEFAULT_PROFILE_ID).owner).toEqual(clone.owner);
    expect(fs.existsSync(root)).toBe(false);
  });

  it.each(BUILTIN_PROFILE_IDS)('protects %s against writes and case aliases', id => {
    const original = store.get(id);
    for (const alias of [id, id.toUpperCase()]) {
      const value = { ...clone, id: alias };
      expectError(() => store.create(value), 403);
      expectError(() => store.update(alias, value), 403);
      expectError(() => store.delete(alias), 403);
    }
    expect(store.get(id)).toEqual(original);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('ignores replacements for the application catalog in the studio root', () => {
    const original = store.get(DEFAULT_PROFILE_ID);
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    fs.writeFileSync(path.join(root, 'profiles', 'strict-po.json'), JSON.stringify({ ...clone, id: DEFAULT_PROFILE_ID }));
    expect(store.get(DEFAULT_PROFILE_ID)).toEqual(original);
    expect(store.list()[0]).toEqual(original);
  });

  it('persists editable clones exclusively, replaces atomically and deletes only in one studio', () => {
    const other = new ProfileStore(path.join(tmp, 'other'));
    const file = path.join(directory, 'my-copy.json');
    expect(store.create(clone)).toEqual(clone);
    const initial = fs.statSync(file);
    expect(initial.mode & 0o777).toBe(0o600);
    expectError(() => store.create({ ...clone, name: 'Duplicate' }), 409);
    expectError(() => store.update(clone.id, { ...clone, id: 'renamed' }), 400);
    expectError(() => store.update(clone.id, { ...clone, owner: {} }), 400);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(clone);
    expectError(() => other.get(clone.id), 404);
    const changed = structuredClone(clone);
    changed.router.model = 'test-model-2.0';
    changed.owner.reasoningEffort = 'high';
    changed.owner.personaPrompt = 'Answer briefly.\nCite the relevant rule.';
    changed.loopPolicy = { maxOuterTurns: 0, maxEnvRecoveryNudges: 0, idleStallMinutes: 5, onCap: 'stop' };
    expect(store.update(clone.id, changed)).toEqual(changed);
    expect(fs.statSync(file).ino).not.toBe(initial.ino);
    expect(new ProfileStore(root).get(clone.id)).toEqual(changed);
    expect(store.list().at(-1)).toEqual(changed);
    expect(store.get(DEFAULT_PROFILE_ID).owner).toEqual(clone.owner);
    store.delete(clone.id);
    expect(fs.readdirSync(directory)).toEqual([]);
    expectError(() => store.get(clone.id), 404);
    expectError(() => store.update(clone.id, clone), 404);
    expectError(() => store.delete(clone.id), 404);
  });
});

describe('strict profile schema', () => {
  it.each(['', '.', '..', '../strict-po', '/absolute', 'a/b', 'a\\b', 'a b', '-x', 'x.json',
    'x%2Fy', 'x\n', 'a\0b', 'a'.repeat(256)])('rejects unsafe ID %j before touching disk', id => {
    expect(ProfileIdSchema.safeParse(id).success).toBe(false);
    expectError(() => store.get(id), 400);
    expectError(() => store.create({ ...clone, id }), 400);
    expectError(() => store.update(id, clone), 400);
    expectError(() => store.delete(id), 400);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('rejects unexpected fields, invalid models, invalid efforts and malformed text', () => {
    const invalid = [
      { extra: true }, { name: ' \t' }, { description: '\n ' }, { name: 'line\nbreak' },
      { description: 'text\0' }, { router: { ...clone.router, extra: false } },
      { owner: { ...clone.owner, extra: false } }, { loopPolicy: { ...clone.loopPolicy, extra: false } },
      { owner: { ...clone.owner, personaPrompt: ' ' } }, { owner: { ...clone.owner, noSpoilerRule: '' } },
      { router: { ...clone.router, systemPrompt: '\t\n' } },
      { router: { ...clone.router, reasoningEffort: 'extreme' } },
      { owner: { ...clone.owner, reasoningEffort: null } },
      ...['', ' ', '-flag', 'a b', 'a\nb', '../model', 'model\0'].map(model => ({ router: { ...clone.router, model } })),
    ];
    for (const fields of invalid) expectError(() => store.create({ ...clone, ...fields }), 400);
    expectError(() => store.create(null), 400);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('rejects credentials and home paths in all free text without echoing the submitted value', () => {
    for (const value of [
      'sk-proj-0123456789abcdef', 'ghp_exampleToken', 'github_pat_exampleToken', 'xoxb-fixture', 'X-Example-Key: opaque', 'Bearer fake',
      'Cookie: session=sample', 'X-Example-Signature: opaque', 'X-Auth: opaque',
      'Basic dXNlcjpwYXNzMQ==', 'https://user:pass@example.test', '-----BEGIN PRIVATE KEY-----',
      'OPENAI_API_KEY=example', '{"refresh_token":"example"}', 'password: example',
      '/Users/example/.codex/auth.json', '/home/example/data', 'C:\\Users\\example\\data', '/root/.config',
    ]) {
      for (const fields of [
        { name: value }, { description: 'Note ' + value },
        { router: { ...clone.router, systemPrompt: 'Input ' + value } },
        { owner: { ...clone.owner, personaPrompt: value } }, { owner: { ...clone.owner, noSpoilerRule: value } },
      ]) {
        expectError(() => store.create({ ...clone, ...fields }), 400);
      }
    }
    expect(() => store.create({ ...clone, id: 'sk-proj-0123456789abcdef' })).toThrow(ProfileError);
    expect(() => store.create({ ...clone, name: 'Bearer secret-value' })).toThrow(/^Invalid profile field name\.$/);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('allows ordinary discussion of credential handling in a prompt', () => {
    const prompt = 'Ask for basic verification. Never request an API key or a password.';
    const value = { ...clone, id: 'task-verification', router: { ...clone.router, systemPrompt: prompt } };
    expect(store.create(value)).toEqual(value);
  });

  it('rejects profile text that would be altered by persistence redaction', () => {
    const value = {
      ...clone,
      id: 'header-instruction',
      owner: { ...clone.owner, personaPrompt: 'Require X-Session-Id: 42. Ask before approving any change.' },
    };
    expectError(() => store.create(value), 400);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('enforces safe integer budgets, the recovery ceiling and wrap-up default', () => {
    const parse = (override: object) => ProfileSchema.safeParse({
      ...clone, loopPolicy: { ...clone.loopPolicy, ...override },
    });
    for (const field of ['maxOuterTurns', 'idleStallMinutes', 'maxEnvRecoveryNudges']) {
      for (const value of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0', null, undefined]) {
        expect(parse({ [field]: value }).success).toBe(false);
      }
      expect(parse({ [field]: 0 }).success).toBe(true);
    }
    expect(parse({ maxOuterTurns: Number.MAX_SAFE_INTEGER, idleStallMinutes: Number.MAX_SAFE_INTEGER }).success).toBe(true);
    expect(parse({ maxEnvRecoveryNudges: 3 }).success).toBe(false);
    expect(parse({ onCap: 'continue' }).success).toBe(false);
    expect(parse({ onCap: undefined })).toMatchObject({ success: true, data: { loopPolicy: { onCap: 'graceful_wrapup' } } });
  });
});

describe('untrusted custom storage', () => {
  function rejectReadsAndWrites() {
    expectError(() => store.list());
    expectError(() => store.get(clone.id));
    expectError(() => store.create(clone));
    expectError(() => store.update(clone.id, clone));
  }
  function rejectAccess() {
    rejectReadsAndWrites();
    expectError(() => store.delete(clone.id));
  }

  it.each(['studio', 'profiles', 'custom'])('rejects a symlink at the %s directory', component => {
    const link = component === 'studio' ? root : component === 'profiles' ? path.dirname(directory) : directory;
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outside, link);
    rejectAccess();
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it.each(['symlink', 'hardlink', 'dangling'])('rejects a %s without modifying its target', kind => {
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'my-copy.json');
    const target = path.join(tmp, 'outside.json');
    const original = JSON.stringify(clone);
    if (kind !== 'dangling') fs.writeFileSync(target, original);
    if (kind === 'hardlink') fs.linkSync(target, file);
    else fs.symlinkSync(target, file);
    rejectAccess();
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(kind !== 'hardlink');
    if (kind === 'dangling') expect(fs.existsSync(target)).toBe(false);
    else expect(fs.readFileSync(target, 'utf8')).toBe(original);
  });

  it('rejects a directory in place of a file', () => {
    const file = path.join(directory, 'my-copy.json');
    fs.mkdirSync(file, { recursive: true });
    rejectAccess();
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });

  it('rejects shadow files while keeping built-in lookups authoritative', () => {
    fs.mkdirSync(directory, { recursive: true });
    const original = store.get(DEFAULT_PROFILE_ID);
    fs.writeFileSync(path.join(directory, 'strict-po.json'), JSON.stringify({ ...clone, id: DEFAULT_PROFILE_ID }));
    expectError(() => store.list());
    expect(store.get(DEFAULT_PROFILE_ID)).toEqual(original);
  });

  it('revalidates JSON, exact IDs and schema on every disk read', () => {
    store.create(clone);
    const file = path.join(directory, 'my-copy.json');
    for (const data of ['{', JSON.stringify({ ...clone, id: 'other' }), JSON.stringify({ ...clone, extra: true }),
      JSON.stringify({ ...clone, description: 'Bearer fake' })]) {
      fs.writeFileSync(file, data);
      rejectReadsAndWrites();
      expect(fs.readFileSync(file, 'utf8')).toBe(data);
      if (data === JSON.stringify({ ...clone, id: 'other' })) {
        expectError(() => store.delete(clone.id), 409);
        expect(fs.readFileSync(file, 'utf8')).toBe(data);
      } else {
        store.delete(clone.id);
        expect(fs.existsSync(file)).toBe(false);
      }
    }
  });
});

it('never publishes a partial profile and permits safe removal of legacy truncated JSON', () => {
  const write = fs.writeFileSync;
  const fault = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((file, _data, options) => {
    write(file, '{', options);
    throw Object.assign(new Error('full'), { code: 'ENOSPC' });
  });
  try { expectError(() => store.create(clone), 500); }
  finally { fault.mockRestore(); }
  expect.soft(fs.readdirSync(directory)).toEqual([]);
  const file = path.join(directory, clone.id + '.json');
  fs.writeFileSync(file, '{');
  store.delete(clone.id);
  expect(store.list().map(p => p.id)).toEqual(BUILTIN_PROFILE_IDS);
  store.create(clone);
  expectError(() => store.create(clone), 409);
  expect(store.get(clone.id)).toEqual(clone);
});

it('recovers a linked profile publication without accepting unrelated hard links', () => {
  const file = path.join(directory, clone.id + '.json');
  for (const operation of ['read', 'delete']) {
    store.create(clone);
    const temp = path.join(directory, '.write-' + crypto.randomUUID());
    fs.linkSync(file, temp);
    if (operation === 'read') expect(store.get(clone.id).id).toBe(clone.id);
    store.delete(clone.id);
    expect(fs.existsSync(temp)).toBe(false);
  }
  store.create(clone);
  fs.linkSync(file, path.join(directory, '.write-unrelated'));
  expectError(() => store.get(clone.id));
  expectError(() => store.delete(clone.id));
});

it('refuses an alias when deleting a profile on either filesystem', () => {
  store.create({ ...clone, id: 'TeamPO' });
  expect.soft(() => store.delete('teampo')).toThrow();
  const name = path.join(directory, 'TeamPO.json');
  expect.soft(fs.existsSync(name)).toBe(true);
  fs.writeFileSync(name, JSON.stringify({ ...clone, id: 'another' }));
  expect(() => store.delete('TeamPO')).toThrow();
});

it('returns 404 for case-variant custom profile lookup and update without modifying the stored file', () => {
  const saved = store.create({ ...clone, id: 'TeamPO' });
  expectError(() => store.get('teampo'), 404);
  expectError(() => store.update('teampo', { ...clone, id: 'teampo', name: 'Renamed' }), 404);
  expect(store.get('TeamPO')).toEqual(saved);
});

it('preserves schema key order and stable digest when updating a forked profile', async () => {
  const { profileDigest } = await import('../src/core/provenance.js');
  const forked = store.create({
    ...clone,
    id: 'forked-copy',
    forkedFrom: { id: DEFAULT_PROFILE_ID, officialDigest: 'a'.repeat(64) },
  });
  const { forkedFrom: _, ...edits } = forked;
  const updated = store.update(forked.id, { ...edits, name: 'Edited copy' });
  const reloaded = store.get(forked.id);
  expect(Object.keys(updated)).toEqual(Object.keys(reloaded));
  expect(profileDigest(updated)).toBe(profileDigest(reloaded));
});

it('hashes profiles canonically regardless of object key order while preserving official digests', async () => {
  const { buildRegistry, loadRegistry, profileDigest } = await import('../src/core/provenance.js');
  const base = {
    ...store.get(DEFAULT_PROFILE_ID),
    id: 'reordered-copy',
    forkedFrom: { id: DEFAULT_PROFILE_ID, officialDigest: 'b'.repeat(64) },
  };
  const reordered = {
    loopPolicy: {
      idleStallMinutes: base.loopPolicy.idleStallMinutes,
      maxEnvRecoveryNudges: base.loopPolicy.maxEnvRecoveryNudges,
      onCap: base.loopPolicy.onCap,
      maxOuterTurns: base.loopPolicy.maxOuterTurns,
    },
    owner: {
      noSpoilerRule: base.owner.noSpoilerRule,
      personaPrompt: base.owner.personaPrompt,
      reasoningEffort: base.owner.reasoningEffort,
      model: base.owner.model,
    },
    router: {
      systemPrompt: base.router.systemPrompt,
      reasoningEffort: base.router.reasoningEffort,
      model: base.router.model,
    },
    description: base.description,
    name: base.name,
    id: base.id,
    forkedFrom: { officialDigest: base.forkedFrom.officialDigest, id: base.forkedFrom.id },
  };
  expect(profileDigest(reordered)).toBe(profileDigest(base));
  const official = loadRegistry();
  const rebuilt = buildRegistry();
  for (const id of BUILTIN_PROFILE_IDS) {
    expect(rebuilt.profiles[id]).toBe(official?.profiles[id]);
  }
});

it('accepts routine REST paths and approximate prose tildes in safeText while still rejecting real host home paths', async () => {
  const { safeText } = await import('../src/core/profiles.js');
  for (const allowed of [
    'Expose GET /users and POST /users/me',
    'Allow path /api/users/list',
    'Redirect to /home',
    'Health at /root/health',
    'Target p99 latency ~ 50ms',
  ]) {
    expect(safeText(allowed), allowed).toBe(true);
  }
  const prompt = 'Expose GET /users and POST /users/me; redirect to /home; health at /root/health; latency ~ 50ms.';
  expect(store.create({ ...clone, id: 'rest-routes', owner: { ...clone.owner, personaPrompt: prompt } }).owner.personaPrompt).toBe(prompt);
  for (const blocked of [
    '/Users/example/.codex/auth.json',
    '/Users/alice',
    '/home/example/data',
    '/home/alice',
    '/home/login',
    'C:\\Users\\example\\data',
    'C:\\Users\\alice',
    '/Documents and Settings/alice',
    '**/Users/alice**',
    os.homedir().toLowerCase(),
    '/root/.config',
    '~/bin',
    '$HOME/bin',
    '${HOME}/bin',
    '%USERPROFILE%\\data',
    'a/.codex/auth.json',
  ]) {
    expect(safeText(blocked), blocked).toBe(false);
  }
  const { publicOutput } = await import('../src/core/public-output.js');
  const saved = store.get('rest-routes');
  expect(publicOutput(saved, root)).toEqual(saved);
  expect(publicOutput(os.homedir().toLowerCase() + '/secret.txt', root)).toBe('~/secret.txt');
});

it('rejects the realpath of a symlinked os.homedir() in safeText', async () => {
  const { safeText } = await import('../src/core/profiles.js');
  const realHome = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'real-home-')));
  const linkHome = path.join(tmp, 'link-home');
  fs.symlinkSync(realHome, linkHome);
  const spy = vi.spyOn(os, 'homedir').mockReturnValue(linkHome);
  try {
    expect(safeText(realHome)).toBe(false);
    expect(safeText(realHome.toUpperCase() + '/project')).toBe(false);
  } finally { spy.mockRestore(); }
});

it('rejects case-variant duplicate custom profile IDs before attempting filesystem creation', () => {
  store.create({ ...clone, id: 'TeamPO' });
  const link = vi.spyOn(fs, 'linkSync');
  try {
    expectError(() => store.create({ ...clone, id: 'teampo' }), 409);
    expect(link).not.toHaveBeenCalled();
  } finally { link.mockRestore(); }
});
