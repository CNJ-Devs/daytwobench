import { runIdPattern } from '../core/patterns.js';
import type { RunState } from '../core/types.js';
import { gitDatabase, offlineGit } from '../core/git.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { imageRuntime, dockerEnv, removeContainer } from '../core/docker.js';
import { spawnManaged } from '../core/process.js';
import { checkedDirectory } from '../core/safe-files.js';
import { offlineCaptureLimit, type runOffline } from '../core/offline.js';

export type VerificationOwner = { image?: string; runId?: string };

export function verificationOwner({ runId, harnessRuntimeDigest }: RunState): VerificationOwner {
  return { runId, image: harnessRuntimeDigest && 'sha256:' + harnessRuntimeDigest };
}

// An independent verifier only needs a local Linux image, the explicitly
// trusted rubric, a single disposable checkout and (for faults) its scratch area.
export function buildOfflineArgs(opts: Parameters<typeof runOffline>[0], name: string, image: string, runId?: string) {
  const args = ['run', '--rm', '--init', '--interactive', '--name', name, '--pull', 'never', '--network', 'none',
    '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--log-driver', 'none',
    '--pids-limit', '256', '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777,size=1g',
    '--user', (process.getuid?.() || 1000) + ':' + (process.getgid?.() || 1000),
    '--env', 'HOME=/tmp', '--env', 'CI=1', '--env', 'npm_config_offline=true',
    ...Object.entries(offlineGit).flatMap(([name, value]) => ['--env', name + '=' + value])];
  if (runId !== undefined) {
    if (!runIdPattern.test(runId)) throw new Error('Invalid container ownership label.');
    args.push('--label', 'io.daytwobench.run=' + runId);
  }
  const writable = new Set(opts.write ?? []);
  const mounts = new Set([...writable, ...opts.read ?? [], opts.cwd]);
  const git = path.join(opts.cwd, '.git');
  if (writable.has(opts.cwd) && fs.existsSync(git)) {
    writable.delete(git);
    mounts.add(git);
  }
  for (const d of mounts) {
    const dir = checkedDirectory(d);
    if (!dir || /[,\r\n]/.test(dir) || dir === path.parse(dir).root) throw new Error('Unsafe offline mount.');
    args.push('--mount', 'type=bind,src=' + dir + ',dst=' + d + (writable.has(d) ? '' : ',readonly'));
  }
  // Docker Desktop can present a bind root as owned by root. Trust only this
  // standalone checkout for this invocation, never the user's Git configuration.
  if (gitDatabase(opts.cwd)) {
    if (!path.isAbsolute(opts.cwd) || path.basename(opts.cwd) === '*') throw new Error('Unsafe Git workspace.');
    args.push('--env', 'GIT_CONFIG_COUNT=3', '--env', 'GIT_CONFIG_KEY_0=safe.directory', '--env', 'GIT_CONFIG_VALUE_0=' + opts.cwd,
      '--env', 'GIT_CONFIG_KEY_1=core.hooksPath', '--env', 'GIT_CONFIG_VALUE_1=/dev/null',
      '--env', 'GIT_CONFIG_KEY_2=core.fsmonitor', '--env', 'GIT_CONFIG_VALUE_2=false', '--env', 'GIT_NO_REPLACE_OBJECTS=1');
  }
  if (opts.cmd !== process.execPath && opts.cmd !== '/bin/sh') throw new Error('Unsupported offline entrypoint.');
  return [...args, '--workdir', opts.cwd, '--entrypoint', opts.cmd === process.execPath ? '/usr/local/bin/node' : '/bin/sh', image, ...opts.args];
}

export function dockerVerifier(owner: VerificationOwner = {}): typeof runOffline {
  // Offline checks use Node or sh, including on images whose only agent is not Codex.
  const image = imageRuntime(null).id;
  if (owner.image !== undefined && image !== owner.image) throw new Error('The pinned Docker image changed.');
  return async opts => {
    const name = 'daytwobench-verify-' + randomUUID();
    const env = dockerEnv();
    try {
      return await spawnManaged({ ...opts, captureLimit: opts.captureLimit ?? offlineCaptureLimit,
        cmd: 'docker', args: buildOfflineArgs(opts, name, image, owner.runId), env });
    } finally {
      removeContainer(name);
    }
  };
}
