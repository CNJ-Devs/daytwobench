import { installFixtures } from './fixture-workflows.js';
// Exercise the real local server with scripted agent turns and isolated tool discovery.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { installCatalogFixture } from './fixture-catalog.js';
import { createStudioServer } from '../src/server/index.js';
import { makeTrack, runInput, ScriptedCodex } from './bench-fixture.js';

const root = fs.realpathSync(os.homedir());
if (!process.send || path.dirname(root) !== fs.realpathSync(os.tmpdir()) ||
    !path.basename(root).startsWith('d2b-ui-') || fs.readdirSync(root).length) {
  throw new Error('The browser fixture requires a fresh, isolated home.');
}
const restoreCatalog = installCatalogFixture();
process.once('exit', restoreCatalog);
makeTrack(root, 2);
installFixtures(root, ['fixture-alpha']);
fs.cpSync('web/dist', path.join(root, 'web/dist'), { recursive: true });
const scripted = new ScriptedCodex('human');
const studio = scripted.studio(root);
const { server } = createStudioServer(root, { orchestrator: studio });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = (server.address() as AddressInfo).port;
const run = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], concurrency: 1 });
const execution = studio.executeRun(run.runId);
let stopped = false;
async function shutdown() {
  if (stopped) return;
  stopped = true;
  if (studio.isActive(run.runId)) studio.cancelRun(run.runId);
  await execution;
  server.closeAllConnections();
  server.close();
  if (process.connected) process.disconnect();
}
process.on('message', () => void shutdown());
process.on('disconnect', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.send({ base: 'http://127.0.0.1:' + port, id: run.runId });
