import fs from 'node:fs';
import { z } from 'zod';
import { sha256Pattern } from '../core/patterns.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import type { ArmRunState } from '../core/types.js';
import { readLocalJson, writeLocalFile, withLocalFile } from '../core/safe-files.js';
import { hashDescriptor, hashFile, verifyFileIntegrity } from '../core/hash.js';
import type { ArmContext } from '../adapters/base.js';
import { emptyForge, type ForgeStore } from './forge-cli.mjs';

const cliSource = fileURLToPath(new URL(import.meta.url.endsWith('.ts')
  ? '../../dist/forge/forge-cli.mjs' : './forge-cli.mjs', import.meta.url));
if (!fs.existsSync(cliSource)) throw new Error('Incomplete production build. Run pnpm build first.');
const cliDigest = hashFile(cliSource);
export const forgeDir = (ctx: Pick<ArmContext, 'armDir'>) => path.join(ctx.armDir, 'forge');
export const forgeIntegrity = (ctx: ArmContext, reworkDir?: string) => verifyFileIntegrity(forgeLayout(ctx.armDir, reworkDir).cli, cliDigest);

function recordedCli(arm: ArmRunState, count = arm.tasks.length) {
  const latest = [arm.onboarding, ...arm.tasks.slice(0, count)].flatMap(step => [...step.binIntegrityBefore, ...step.binIntegrityAfter])
    .findLast(r => r.target.endsWith('/forge-cli.mjs'));
  return latest?.matched && latest.expectedSha256 === latest.actualSha256 ? latest.expectedSha256 : undefined;
}

// The inherited receipts stay immutable. Anchor a replacement to the last
// retained stage before exposing the new executable, even on a fresh branch.
export function recordCliMigration(root: string, arm: ArmRunState, count: number) {
  const from = recordedCli(arm, count);
  if (from && from !== cliDigest) {
    writeLocalFile(path.join(root, 'cli-migration.json'), JSON.stringify({ from, to: cliDigest }), false);
  }
}

const digest = z.string().regex(sha256Pattern);
const migration = z.object({ from: digest, to: digest, retained: digest.optional(), pending: digest.optional() }).strict();

// A retry can discard the latest stage receipt before replacing the binary.
// Keep both anchors across that state write and both binaries across rename.
export function checkpointCli(arm: ArmRunState, refreshAt?: number, mode: 'prepare' | 'install' = 'install') {
  const { cli, root } = forgeLayout(path.dirname(arm.repoDir));
  const previous = recordedCli(arm);
  const actual = withLocalFile(cli, hashDescriptor);
  if (!previous || !actual) return false;
  const file = path.join(root, 'cli-migration.json');
  if (actual !== previous) {
    const receipt = migration.safeParse(readLocalJson(file, 1024)).data;
    if (!receipt || (receipt.from !== previous && receipt.retained !== previous) ||
        (receipt.to !== actual && receipt.pending !== actual)) return false;
  }
  if (refreshAt === undefined) return true;
  const retained = recordedCli(arm, refreshAt);
  if (!retained) return false;
  const prepareOnly = mode === 'prepare';
  if (prepareOnly && retained === previous) return true;
  if (prepareOnly || actual !== cliDigest) {
    writeLocalFile(file, JSON.stringify({ from: previous, to: actual,
      ...(retained !== previous && { retained }), ...(!prepareOnly && { pending: cliDigest }) }), false);
  }
  if (prepareOnly) return true;
  if (actual !== cliDigest) {
    const temp = path.join(root, '.cli-' + randomUUID());
    try {
      fs.copyFileSync(cliSource, temp, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(temp, 0o555);
      if (withLocalFile(temp, hashDescriptor) !== cliDigest || withLocalFile(cli, hashDescriptor) !== actual) return false;
      fs.renameSync(temp, cli);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  if (retained === cliDigest) fs.rmSync(file, { force: true });
  else recordCliMigration(root, arm, refreshAt);
  return true;
}

export function provisionForge(ctx: ArmContext, store = emptyForge()) {
  const layout = forgeLayout(ctx.armDir);
  fs.mkdirSync(layout.state, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(layout.root, 'receipts'), { mode: 0o700 });
  initialize(layout, store);
}

function initialize({ cli, env }: ReturnType<typeof forgeLayout>, store: ForgeStore) {
  fs.copyFileSync(cliSource, cli, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(cli, 0o555);
  fs.writeFileSync(env.FORGE_STORE_PATH, JSON.stringify(store, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

export function forgeLayout(armDir: string, reworkDir?: string) {
  const root = reworkDir ?? forgeDir({ armDir });
  const state = reworkDir ?? path.join(root, 'state');
  const cli = path.join(root, 'forge-cli.mjs');
  const store = path.join(state, 'issues.json');
  const env = { FORGE_CLI: cli, FORGE_STORE_PATH: store, ISSUE_STORE_PATH: store, ISSUE_STORE_BASENAME: 'issues.json' };
  return { root, state, cli, env };
}

// Only the mutable database directory is a sandbox write root. The CLI and the
// parent-generated verification receipts are deliberately outside that root.
export function withForge<T extends { env: NodeJS.ProcessEnv; addDirs: string[] }>(
  ctx: ArmContext, runtime: T, reworkDir?: string,
) {
  const { state, env } = forgeLayout(ctx.armDir, reworkDir);
  return { ...runtime, env: { ...runtime.env, ...env }, addDirs: [...new Set([...runtime.addDirs, state])] };
}

export function createReworkForge(ctx: ArmContext, store: ForgeStore) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'd2b-rework-'));
  try {
    const layout = forgeLayout(ctx.armDir, root);
    initialize(layout, store);
    fs.writeFileSync(path.join(root, 'rework-pin.json'),
      JSON.stringify({ mode: 'rework', allowedStore: layout.env.FORGE_STORE_PATH }) + '\n',
      { flag: 'wx', mode: 0o444 });
    return root;
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
