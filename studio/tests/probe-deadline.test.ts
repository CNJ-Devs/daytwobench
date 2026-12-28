import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnManaged } from '../src/core/process.js';
import { expect, it, vi } from 'vitest';

it.each([false, true])('bounds the entire parallel transport probe with workspace override %s', async override => {
  // Run a copy with a private home and a private transport record. The fixture
  // never inherits the user's environment, configuration or Codex executable.
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-deadline-'));
  try {
    const scripts = path.join(root, 'scripts');
    const tools = path.join(root, 'tools');
    const bin = path.join(tools, 'codex');
    for (const dir of [scripts, tools]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    for (const file of ['probe-models.ts', 'probe-files.ts']) {
      fs.copyFileSync(path.join('scripts', file), path.join(scripts, file));
    }
    for (const name of ['src', 'node_modules']) fs.symlinkSync(path.resolve(name), path.join(root, name), 'dir');
    fs.writeFileSync(bin, `#!${process.execPath}
import fs from 'node:fs';
if (!process.env.CODEX_HOME?.endsWith('/.codex-home')) process.exit(2);
fs.appendFileSync(${JSON.stringify(path.join(root, 'calls'))}, process.argv[2] + '\\n');
process.on('SIGTERM', () => {});
process.stdin.resume();
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    const run = await spawnManaged({
      cmd: process.execPath, args: ['--import', 'tsx', 'scripts/probe-models.ts'], cwd: root,
      env: { ...(override && { DAYTWOBENCH_DATA_DIR: path.join(root, 'data') }), PATH: [tools, '/usr/bin', '/bin'].join(path.delimiter), HOME: root, TMPDIR: root },
      timeoutMs: 14_000,
    });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').sort())
      .toEqual(['app-server', 'exec', 'exec', 'exec']);
    const recorded = JSON.parse(fs.readFileSync(path.join(root, override ? 'data' : '.', '.local/transport.json'), 'utf8'));
    for (const key of ['native', 'router', 'owner', 'alternateRouter']) expect(recorded[key].status).toBe('timeout');
    expect(recorded.personalSessionsAdded).toBe(0);
    expect(recorded.elapsedMs).toBeGreaterThanOrEqual(8600);
    expect(recorded.elapsedMs).toBeLessThanOrEqual(10_000);
  } finally { fs.rmSync(root, { force: true, recursive: true }); }
}, 18_000);

it.each([['probe-codex-isolation', 'SIGTERM'], ['probe-models', 'SIGINT'], ['probe-codex-isolation', 'SIGHUP'], ['probe-models', 'SIGHUP']] as const)(
  'cleans up interrupted diagnostic %s on %s', async (script, signal) => {
    const { spawn } = await import('node:child_process');
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-interrupt-'));
    const calls = path.join(root, 'calls');
    const children = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(Number) : [];
    fs.writeFileSync(path.join(root, 'codex'), `#!${process.execPath}
      require('node:fs').writeFileSync(${JSON.stringify(path.join(root, 'observed-home'))}, process.env.CODEX_HOME || '');
      require('node:fs').appendFileSync(${JSON.stringify(calls)}, process.pid + '\\n');
      setTimeout(() => process.exit(1), 9000);`, { mode: 0o700 });
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/' + script + '.ts'], {
      env: { PATH: [root, '/usr/bin', '/bin'].join(path.delimiter), HOME: root, TMPDIR: root, DAYTWOBENCH_DATA_DIR: root },
      stdio: 'ignore',
    });
    const exit = once(child, 'exit');
    try {
      await vi.waitFor(() => expect(children().length).toBe(script === 'probe-models' ? 4 : 1), { timeout: 5000 });
      if (script === 'probe-codex-isolation' && signal === 'SIGTERM')
        expect.soft(path.basename(fs.readFileSync(path.join(root, 'observed-home'), 'utf8'))).toBe('.codex-home');
      child.kill(signal);
      expect.soft(await exit).toEqual([1, null]);
      expect.soft(fs.readdirSync(root).filter(f => /^d2b-.*-probe-/.test(f))).toEqual([]);
      for (const pid of children()) expect.soft(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await exit;
      for (const pid of children()) { try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ } }
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

it('does not approve native transport for a replacement CLI swapped after handshake', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-probe-swap-'));
  try {
    const scripts = path.join(root, 'scripts');
    const tools = path.join(root, 'tools');
    const bin = path.join(tools, 'codex');
    for (const dir of [scripts, tools]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    for (const file of ['probe-models.ts', 'probe-files.ts']) {
      fs.copyFileSync(path.join('scripts', file), path.join(scripts, file));
    }
    for (const name of ['src', 'node_modules']) fs.symlinkSync(path.resolve(name), path.join(root, name), 'dir');
    fs.writeFileSync(bin, `#!${process.execPath}
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const mode = process.argv[2];
const binPath = ${JSON.stringify(bin)};
if (mode === 'app-server') {
  const lines = createInterface({ input: process.stdin });
  let turnId = 't1', threadId = 'th1', code = 'ok';
  const send = obj => console.log(JSON.stringify(obj));
  lines.on('line', line => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
    if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: threadId }, approvalPolicy: 'never', sandbox: { type: 'workspaceWrite', networkAccess: false } } });
    if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
      return send({ id: 'q1', method: 'item/tool/requestUserInput', params: { threadId, turnId, isBlocking: true, questions: [{ id: 'q', question: 'Code?', isSecret: false }] } });
    }
    if (msg.id === 'q1') {
      code = msg.result.answers.q.answers[0];
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'm1', phase: 'final_answer', text: code } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
      // Replace the binary on disk after native handshake completes.
      fs.writeFileSync(binPath + '.new', '#!/bin/sh\\n# replacement CLI bytes\\nexit 0\\n', { mode: 0o700 });
      fs.renameSync(binPath + '.new', binPath);
    }
  });
} else {
  setTimeout(() => process.exit(1), 500);
}
`, { mode: 0o700 });
    const run = await spawnManaged({
      cmd: process.execPath, args: ['--import', 'tsx', 'scripts/probe-models.ts'], cwd: root,
      env: { DAYTWOBENCH_DATA_DIR: path.join(root, 'data'), PATH: [tools, '/usr/bin', '/bin'].join(path.delimiter), HOME: root, TMPDIR: root },
      timeoutMs: 14_000,
    });
    const st = fs.statSync(bin);
    const replacementFp = [st.dev, st.ino, st.size, st.mtimeMs].join('-');
    const recorded = JSON.parse(fs.readFileSync(path.join(root, 'data', '.local/transport.json'), 'utf8'));
    expect(recorded.native.requested).toBe(true);
    expect(recorded.native.status === 'passed' && recorded.fingerprint === replacementFp).toBe(false);
    expect(run.exitCode).not.toBeNull();
  } finally { fs.rmSync(root, { force: true, recursive: true }); }
}, 18_000);
