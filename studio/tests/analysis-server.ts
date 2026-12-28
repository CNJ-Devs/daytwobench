import { installFixtures } from './fixture-workflows.js';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createStudioServer } from '../src/server/index.js';
import { makeTrack, runInput, ScriptedCodex, write } from './bench-fixture.js';
import { installCatalogFixture } from './fixture-catalog.js';

const root = fs.realpathSync(os.homedir());
if (!process.send || path.dirname(root) !== fs.realpathSync(os.tmpdir()) ||
  !path.basename(root).startsWith('d2b-analysis-') || fs.readdirSync(root).length)
  throw new Error('Requires a fresh home.');
const restore = installCatalogFixture();
process.once('exit', restore);
const dir = makeTrack(root, 2), file = path.join(dir, 'exam.json');
const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
spec.tasks[1].tags = ['reporting']; spec.tasks[0].expectsOwnerDecision = true;
write(file, JSON.stringify(spec));
const second = path.join(root, 'tracks', 'second-ledger');
fs.cpSync(dir, second, { recursive: true });
write(path.join(second, 'exam.json'), JSON.stringify({ ...spec, trackId: 'second-ledger', title: 'Settlement acceptance fixture' }));
installFixtures(root, ['fixture-alpha']);
fs.cpSync('web/dist', path.join(root, 'web/dist'), { recursive: true });
const studio = new ScriptedCodex('human').studio(root);
const ids: string[] = [];
for (let i = 1; i <= 2; i++) {
  const run = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'],
    autoApproveEscalations: true, cohortId: 'sample-test', trial: i, trials: 3 });
  const state = await studio.executeRun(run.runId);
  if (!state.hasVerdict) throw new Error('Fixture scoring failed.');
  ids.push(run.runId);
}
const { server } = createStudioServer(root, { orchestrator: studio });
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const stop = () => { server.closeAllConnections(); server.close(); if (process.connected) process.disconnect(); };
process.once('message', stop); process.on('disconnect', () => server.close());
process.send({ base: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, ids });
