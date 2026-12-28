import { DEFAULT_PROFILE_ID, capActions, defaultCapAction, efforts, profileLimits } from './profile-contract.js';
import { awsAccessKey, headerField, isPrototypeKey, modelIdSyntax, multilineControl, privateKeyHeader, publicIdentifier, safeIdPattern, serviceToken, singleLineControl } from './patterns.js';
import { unchangedByRedaction } from './codex-home.js';
import { maskPortableHome } from './public-output.js';
import { fork } from './catalog-schema.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createDefinition, definitionIds, recoverPublication, readLocalJson, writeLocalFile } from './safe-files.js';

export { DEFAULT_PROFILE_ID } from './profile-contract.js';
export const BUILTIN_PROFILE_IDS: readonly string[] = Object.freeze([
  DEFAULT_PROFILE_ID, 'busy-founder', 'collaborative-tl',
]);
const builtinDirectory = fileURLToPath(new URL('../../profiles/', import.meta.url));

// Profiles travel with runs. Check literal values without loading any local credentials.
const credentialPatterns = [
  serviceToken, privateKeyHeader, awsAccessKey,
  new RegExp(headerField.source + /["']?\s*[:=]/.source, 'i'),
  /\bbearer\s+\S+|\bbasic\s+(?=[a-z0-9+/]*[0-9+/=])[a-z0-9+/]{8,}={0,2}/i,
  /(?:api[ _-]?key|authorization|password|passwd|secret|token|credential|private[ _-]?key)["']?\s*[:=]/i,
  /:\/\/[^/\s:@]+:[^/\s@]+@/,
];
const pathStart = String.raw`(?:^|[\s"'\x60<>:=(\[,;{@|]|file:\/\/)`;
const homePathSensitive = new RegExp(String.raw`${pathStart}\/Users\/[^/\s"'<>]+`);
const homePath = new RegExp(
  String.raw`(?:${pathStart}(?:(?:[a-z]:)?\/(?:home|documents and settings)\/[^/\s"'<>]+|[a-z]:\/users\/[^/\s"'<>]+|\/root\/\.|~\/)|(?:${pathStart}|\/)\.codex(?=\/|$|[\s"'<>])|\$(?:home\b|\{home\})|%userprofile%)`,
  'i',
);

export function safeText(value: string): boolean {
  const normalized = value.normalize('NFKC').replace(/\\([/"'])/g, '$1').replaceAll('\\', '/');
  const lower = normalized.toLowerCase();
  const homes = new Set<string>([os.homedir()]);
  try { homes.add(fs.realpathSync.native(os.homedir())); } catch { /* A mocked or absent home may not exist. */ }
  for (const dir of homes) {
    const home = dir.replaceAll('\\', '/').toLowerCase();
    if (home.length > 1 && lower.includes(home)) return false;
  }
  if (maskPortableHome(normalized) !== normalized) return false;
  return !homePathSensitive.test(normalized) && !homePath.test(normalized) && !credentialPatterns.some(pattern => pattern.test(normalized));
}

function text(max: number, multiline = false) {
  const controls = multiline ? multilineControl : singleLineControl;
  return z.string().min(1).max(max)
    .refine(value => Boolean(value.trim()) && !controls.test(value), 'Enter valid, nonblank text.')
    .refine(value => safeText(value) && unchangedByRedaction(value), 'Remove credentials and local home paths.');
}

export const ProfileIdSchema = text(64).refine(value => safeIdPattern.test(value) && publicIdentifier(value) && unchangedByRedaction(value),
  'Start with a letter or digit and use only letters, digits, underscores and hyphens.');

// Keep the profile module independent of the run schemas that embed it.
const model = text(128).refine(id =>
  modelIdSyntax.test(id) && !isPrototypeKey(id) && publicIdentifier(id) && unchangedByRedaction(id), 'Invalid model name.');
const reasoningEffort = z.enum(efforts);
const limit = z.number().int().nonnegative().safe();
export const ProfileSchema = z.object({
  id: ProfileIdSchema,
  forkedFrom: fork.optional(),
  name: text(profileLimits.name),
  description: text(profileLimits.description, true),
  router: z.object({ model, reasoningEffort, systemPrompt: text(profileLimits.systemPrompt, true) }).strict(),
  owner: z.object({
    model, reasoningEffort, personaPrompt: text(profileLimits.personaPrompt, true),
    noSpoilerRule: text(profileLimits.noSpoilerRule, true),
  }).strict(),
  loopPolicy: z.object({
    maxOuterTurns: limit,
    onCap: z.enum(capActions).default(defaultCapAction),
    maxEnvRecoveryNudges: limit.max(profileLimits.maxEnvRecoveryNudges),
    idleStallMinutes: limit,
    taskTimeoutSec: limit.optional(),
  }).strict(),
}).strict();
export type Profile = z.infer<typeof ProfileSchema>;

export class ProfileError extends Error {
  constructor(public readonly status: number, message: string, readonly field?: string) {
    super(message);
    this.name = 'ProfileError';
  }
}

function parseId(value: string): string {
  const result = ProfileIdSchema.safeParse(value);
  if (!result.success) throw new ProfileError(400, 'Invalid profile ID.');
  return result.data;
}

function parseProfile(value: unknown): Profile {
  const result = ProfileSchema.safeParse(value);
  if (!result.success) {
    // Zod messages can contain submitted values or unexpected keys.
    const field = result.error.issues[0].path.join('.');
    throw new ProfileError(400, field ? 'Invalid profile field ' + field + '.' : 'Invalid profile.', field);
  }
  return result.data;
}

function requireCustom(id: string) {
  if (BUILTIN_PROFILE_IDS.includes(id.toLowerCase())) {
    throw new ProfileError(403, 'Built-in profiles are read-only. Clone with a different ID.');
  }
}

function storage<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ProfileError) throw error;
    throw new ProfileError(500, 'Profile storage is unsafe, invalid or unavailable.');
  }
}

function readProfile(directory: string, id: string): Profile {
  const file = path.join(directory, id + '.json');
  if (directory !== builtinDirectory) recoverPublication(file);
  const data = readLocalJson(file, 512 * 1024);
  if (data === undefined) {
    if (directory === builtinDirectory) throw new ProfileError(500, 'Missing built-in profile.');
    throw new ProfileError(404, 'Profile not found.');
  }
  const profile = ProfileSchema.parse(data);
  if (profile.id !== id) throw new ProfileError(500, 'Stored profile ID does not match its filename.');
  return profile;
}

export class ProfileStore {
  private readonly directory: string;

  constructor(studioRoot: string) {
    this.directory = path.resolve(studioRoot, 'profiles', 'custom');
  }

  list(): Profile[] {
    return storage(() => {
      const profiles = BUILTIN_PROFILE_IDS.map(id => readProfile(builtinDirectory, id));
      for (const id of definitionIds(this.directory)) {
        requireCustom(parseId(id));
        profiles.push(readProfile(this.directory, id));
      }
      return profiles;
    });
  }

  get(id: string): Profile {
    parseId(id);
    if (BUILTIN_PROFILE_IDS.includes(id)) return storage(() => readProfile(builtinDirectory, id));
    requireCustom(id);
    return storage(() => {
      if (!definitionIds(this.directory).includes(id)) throw new ProfileError(404, 'Profile not found.');
      return readProfile(this.directory, id);
    });
  }

  create(value: unknown): Profile {
    const profile = parseProfile(value);
    requireCustom(profile.id);
    return storage(() => {
      if (definitionIds(this.directory).some(existing => existing.toLowerCase() === profile.id.toLowerCase())) {
        throw new ProfileError(409, 'Profile ID already exists.');
      }
      return createDefinition(this.directory, profile, error =>
        (error as NodeJS.ErrnoException).code === 'EEXIST' ? new ProfileError(409, 'Profile ID already exists.') : error);
    });
  }

  update(id: string, value: unknown): Profile {
    requireCustom(parseId(id));
    const profile = parseProfile(value);
    if (profile.id !== id) throw new ProfileError(400, 'Profile ID cannot change.');
    return storage(() => {
      if (!definitionIds(this.directory).includes(id)) throw new ProfileError(404, 'Profile not found.');
      const old = readProfile(this.directory, id);
      const saved = old.forkedFrom ? ProfileSchema.parse({ ...profile, forkedFrom: old.forkedFrom }) : profile;
      writeLocalFile(path.join(this.directory, id + '.json'), JSON.stringify(saved, null, 2) + '\n', false);
      return saved;
    });
  }

  delete(id: string): void {
    requireCustom(parseId(id));
    storage(() => {
      const file = path.join(this.directory, id + '.json');
      recoverPublication(file);
      if (!definitionIds(this.directory).includes(id)) throw new ProfileError(404, 'Profile not found.');
      try {
        const stored = readLocalJson(file, 512 * 1024);
        if (!stored || typeof stored !== 'object' || !('id' in stored) || stored.id !== id)
          throw new ProfileError(409, 'Stored profile ID does not match its filename.');
      } catch (error) {
        // Allow cleanup of truncated legacy files only under their exact filename.
        if (!(error instanceof SyntaxError)) throw error;
      }
      fs.unlinkSync(file);
    });
  }
}
