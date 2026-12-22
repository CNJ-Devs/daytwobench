// The browser suite always uses disposable evidence and a scripted runner.
import { installFixtures } from './fixture-workflows.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { installCatalogFixture } from './fixture-catalog.js';
import { makeTrack, result, ScriptedCodex, write } from './bench-fixture.js';

const restore = installCatalogFixture();
process.once('exit', restore);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(0));
{
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-browser-clean-'));
  process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  process.env.HOME = root;
  delete process.env.DAYTWOBENCH_TRACKS_DIR;
  delete process.env.DAYTWOBENCH_WORKFLOWS_DIR;
  delete process.env.DAYTWOBENCH_CATALOG_DIR;
  const dir = makeTrack(root, 3);
  installFixtures(root);
  const meta = path.join(dir, 'exam.json');
  const trackId = 'mini-oracle-ts';
  write(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta, 'utf8')), trackId }));
  fs.renameSync(dir, path.join(root, 'tracks', trackId));
  fs.cpSync('web/dist', path.join(root, 'web/dist'), { recursive: true });
  const { BenchOrchestrator } = await import('../dist/engine/orchestrator.js');
  const { createStudioServer } = await import('../dist/server/index.js');
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async options => {
    const schema = options.outputSchemaPath && JSON.parse(fs.readFileSync(options.outputSchemaPath, 'utf8')).properties;
    if (schema?.answers) return result(JSON.stringify({ answers: [{ id: 'source', answer: 'A ready flag.', citations: ['ledger.mjs:1'] }] }));
    if (schema?.scores) return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
      missedFacts: [], forbiddenHits: [], rationale: 'The citation supports the answer.' }] }));
    return fake.run(options);
  } });
  const state = studio.createRun({ trackId, skipGate: true, arms: ['agent-default', 'fixture-alpha'], reworkEnabled: false });
  const completed = await studio.executeRun(state.runId);
  if (!completed.hasVerdict) throw new Error('Could not create deterministic browser evidence.');
  const { server } = createStudioServer(root, { orchestrator: studio });
  server.listen(Number(process.argv[2]), '127.0.0.1');
}
