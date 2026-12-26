// Full operator UI over a private, scored three-harness workspace.
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { strict as assert } from 'node:assert';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installCatalogFixture } from './fixture-catalog.js';
import { harnessStudio, installHarnessBinaries, manifest, modelRecord, stubProvider, synthetic } from './harness-fixtures.js';
import { makeTrack, runInput } from './bench-fixture.js';
import { createStudioServer } from '../src/server/index.js';
import { HarnessStore } from '../src/core/harness-registry.js';
import { ModelStore } from '../src/core/models.js';

const root = fs.realpathSync(os.homedir());
assert.ok(process.send && path.dirname(root) === fs.realpathSync(os.tmpdir()) &&
  path.basename(root).startsWith('d2b-harness-ui-') && !fs.readdirSync(root).length);
const restore = installCatalogFixture();
process.once('exit', restore);
const bin = path.join(root, 'programs');
installHarnessBinaries(bin);
process.env.PATH = bin + path.delimiter + process.env.PATH;
const key = 'host-only-test-value-' + randomUUID();
process.env.D2B_FIXTURE_API_KEY = key;
const provider = await stubProvider(key);
makeTrack(root);
fs.cpSync('web/dist', path.join(root, 'web/dist'), { recursive: true });
new HarnessStore(root).register(manifest);
const studio = harnessStudio(root);
const models = new ModelStore(root);
const ids: Record<string, string> = {};
for (const cli of synthetic) {
  const model = 'mock-' + cli.id;
  models.create(modelRecord(model, cli.protocol, provider.origin));
  const qa = cli.id !== manifest.id;
  const run = studio.createRun({ ...runInput, harness: cli.id, isolationMode: 'docker', model,
    handoffQaEnabled: qa, judgeModel: qa ? 'gpt-6-luna' : undefined });
  const state = await studio.executeRun(run.runId);
  assert.equal(state.status, 'completed');
  assert.equal(state.hasVerdict, true);
  assert.equal(state.optionalChecks?.handoffQa, qa ? 'completed' : 'skipped');
  ids[cli.id] = state.runId;
}
assert.equal(provider.calls.length, 11);
assert.deepEqual(provider.failures, []);
const { server } = createStudioServer(root, { orchestrator: studio });
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const stop = async () => {
  server.closeAllConnections(); server.close();
  await provider.close();
  if (process.connected) process.disconnect();
};
process.once('message', () => void stop());
process.once('disconnect', () => { if (server.listening) void stop(); });
process.send!({ base: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, ids });
