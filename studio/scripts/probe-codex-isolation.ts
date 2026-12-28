import { DEFAULT_MODEL_ID } from '../src/core/types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withInterrupt } from '../src/core/process.js';
import { createIsolatedCodexHome, sealIsolatedCodexHome } from '../src/core/codex-home.js';
import { runCodexTurn } from '../src/core/codex-runner.js';
import { sessionFiles } from './probe-files.js';

async function probe(root: string, abortSignal: AbortSignal) {
  const cwd = path.join(root, 'repo');
  const codexHome = path.join(root, '.codex-home');
  const model = DEFAULT_MODEL_ID;
  const skill = path.join(cwd, '.agents', 'skills', 'probe-skill');
  fs.mkdirSync(skill, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(skill, 'SKILL.md'),
    '---\nname: probe-skill\ndescription: Probe skill\n---\n# Probe Skill\nSECRET_REPO_SKILL_TOKEN=COBALT_991\n',
    { flag: 'wx', mode: 0o600 },
  );
  if (spawnSync('git', ['init', '-q'], { cwd, stdio: 'ignore', timeout: 4000 }).status !== 0) return false;

  createIsolatedCodexHome({ targetDir: codexHome, model, reasoningEffort: 'persistent' });
  const before = sessionFiles();
  const options = { abortSignal, codexHome, cwd, model, reasoningEffort: 'persistent', sandbox: 'workspace-write', timeoutSec: 90 } as const;
  const first = await runCodexTurn({
    ...options,
    prompt: 'Remember this exact codeword: AMBER_472. Reply ONLY with: TURN1_ACK AMBER_472',
  });
  if (abortSignal.aborted || !first.ok || !first.threadId) return false;

  const resumed = await runCodexTurn({
    ...options,
    resumeThreadId: first.threadId,
    prompt: 'What was the exact codeword from turn 1? Reply ONLY with the codeword.',
  });
  abortSignal.throwIfAborted();
  const local = await runCodexTurn({
    ...options,
    reasoningEffort: 'medium',
    sandbox: 'read-only',
    prompt: 'Read .agents/skills/probe-skill/SKILL.md and return only the exact value of SECRET_REPO_SKILL_TOKEN.',
  });

  // Only emit checks and counts. Even sanitized child diagnostics can include
  // information about the environment, provider, personal skills or session IDs.
  const rememberedCodeword = resumed.finalMessage.includes('AMBER_472');
  const repoSkillReadable = local.finalMessage.includes('COBALT_991');
  const leakedToRealCodexHome = [...sessionFiles()].filter((file) => !before.has(file)).length;
  const isolatedSessionCount = [...sessionFiles(codexHome)].filter(file => file.endsWith('.jsonl')).length;
  console.log(JSON.stringify({
    execOk: first.ok,
    resumeOk: resumed.ok,
    skillTurnOk: local.ok,
    rememberedCodeword,
    repoSkillReadable,
    leakedToRealCodexHome,
    isolatedSessionCount,
  }));
  return resumed.ok && rememberedCodeword && local.ok && repoSkillReadable &&
    isolatedSessionCount >= 1 && leakedToRealCodexHome === 0;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-codex-probe-'));
  try {
    return await withInterrupt(async signal => (await probe(root, signal)) && !signal.aborted);
  } finally {
    try { sealIsolatedCodexHome(path.join(root, '.codex-home')); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
}

const passed = await main().catch(() => {
  console.error('Isolation probe failed before completion. Check the local CLI and sandbox.');
  return false; // Provider errors can include credentials.
});
if (passed) {
  console.log('ALL_ISOLATION_PROBES_OK');
} else {
  console.error('ISOLATION_PROBE_INCOMPLETE');
  process.exitCode = 1;
}
