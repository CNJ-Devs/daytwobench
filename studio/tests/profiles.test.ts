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
      store.delete(clone.id);
      expect(fs.existsSync(file)).toBe(false);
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
