import fs from 'node:fs';
import path from 'node:path';
import { buildDataRegistry, buildRegistry, canonical, loadDataRegistry, loadRegistry, serializeDataRegistry } from '../src/core/provenance.js';
import { canonicalPath, readLocalUtf8, writeLocalFile } from '../src/core/safe-files.js';
import { installation, protectedEnginePaths, requireProductionBuild } from '../src/core/release-info.js';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  'tracks-dir': { type: 'string' }, 'workflows-dir': { type: 'string' }, registry: { type: 'string' },
} });
for (const [key, value] of Object.entries(values)) {
  if (!value?.trim()) throw new Error('Supply a nonempty path for --' + key);
}
const sync = positionals[0] === 'sync';
if ((!sync && positionals[0] !== 'verify') || positionals.length !== 1) throw new Error('Choose sync or verify.');
const file = path.join(installation, 'official-registry.json');
requireProductionBuild();
const current = buildRegistry();
const { tracks, ...engine } = current;
const external = values.registry && path.resolve(values.registry);
if (external) {
  const official = fs.lstatSync(file);
  const target = fs.lstatSync(external, { throwIfNoEntry: false });
  const location = (name: string) => {
    const dir = path.dirname(name);
    return path.join(fs.existsSync(dir) ? fs.realpathSync.native(dir) : dir, path.basename(name)).toLowerCase();
  };
  if (location(external) === location(file) || (target?.dev === official.dev && target.ino === official.ino)) {
    throw new Error('Use a separate benchmark data registry.');
  }
}
if (!external && (values['tracks-dir'] || values['workflows-dir'])) throw new Error('Supply --registry FILE for benchmark data.');
const registryText = JSON.stringify(engine, null, 2) + '\n';
if (sync && !external) writeLocalFile(file, registryText, false);
const expected = loadRegistry();
if (!expected || canonical(expected) !== canonical(current)) throw new Error('The engine or a built-in profile differs from the official registry.');
// The runtime fingerprints the registry bytes, including whitespace and key order.
if (readLocalUtf8(file, 2 * 1024 * 1024) !== registryText) throw new Error('Noncanonical engine registry. Run provenance:sync.');
// A bind mount can have a distinct canonical path but the same filesystem identity.
function checkRegistryTarget(target: string, packages: string[]) {
  const seen = new Set<string>();
  const identity = (stat: fs.BigIntStats) => stat.dev + ':' + stat.ino;
  const pending = [...packages];
  while (pending.length) {
    const file = pending.pop()!;
    const stat = fs.lstatSync(file, { bigint: true });
    const id = identity(stat);
    if (seen.has(id)) continue;
    seen.add(id);
    if (stat.isDirectory()) for (const name of fs.readdirSync(file)) pending.push(path.join(file, name));
  }
  // Include the nearest existing ancestor when the registry needs new directories.
  for (let file = target; ; file = path.dirname(file)) {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat && seen.has(identity(stat))) throw new Error('Write the registry outside the fingerprinted packages.');
    if (file === path.dirname(file)) break;
  }
}

let data;
if (external) {
  if (!values['tracks-dir'] && !values['workflows-dir']) throw new Error('Supply the external catalog directories.');
  data = buildDataRegistry(values['tracks-dir'], values['workflows-dir']);
  if (sync) {
    const packages = protectedEnginePaths();
    for (const [mount, pins] of [[values['tracks-dir'], data.tracks], [values['workflows-dir'], data.workflows]] as const) {
      if (!mount) continue;
      const relative = path.relative(canonicalPath(mount).toLowerCase(), canonicalPath(external).toLowerCase());
      const folder = relative.split(path.sep)[0];
      for (const id of Object.keys(pins)) packages.push(path.join(mount, id));
      if (Object.keys(pins).some(id => id.toLowerCase() === folder)) {
        throw new Error('Write the registry outside the fingerprinted packages.');
      }
    }
    checkRegistryTarget(external, packages);
    writeLocalFile(external, serializeDataRegistry(data));
    if (canonical(buildRegistry()) !== canonical(current)) throw new Error('Engine changed during registry publication.');
    const after = buildDataRegistry(values['tracks-dir'], values['workflows-dir']);
    if (canonical(after) !== canonical(data)) throw new Error('Benchmark data changed during registry publication.');
  }
  if (canonical(data) !== canonical(loadDataRegistry(external))) throw new Error('The mounted benchmark data differs from the independent registry.');
}
console.log(JSON.stringify({ status: 'PASS', version: current.version, releaseId: current.releaseId, workflows: Object.keys(current.workflows).length,
  profiles: Object.keys(current.profiles).length, verifiedTracks: Object.keys(data?.tracks ?? {}), verifiedPackages: Object.keys(data?.workflows ?? {}) }));
