import { offlineGit } from './git.js';
import type { ProbeFailure } from './tool-contract.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configuredPython, offlinePath } from './host-requirements.js';
import { spawnManaged } from './process.js';
import { checkedDirectory } from './safe-files.js';

export const offlineCaptureLimit = 64 * 1024;
export function remainingMs(deadline: number, limit: number) {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw new Error('Offline time budget exhausted.');
  return Math.min(remaining, limit);
}

type OfflineOptions = {
  cmd: string;
  args: string[];
  cwd: string;
  read?: string[];
  write?: string[];
  stdin?: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  captureLimit?: number;
};

// The child has no access to the Studio process environment. The Node runtime
// may be managed by nvm and therefore outside /usr and /opt/homebrew.
function offlineCommand(opts: OfflineOptions, tmp: string) {
  const cwd = checkedDirectory(opts.cwd);
  if (!cwd) throw new Error('Missing offline workspace.');
  const tools = path.dirname(fs.realpathSync(process.execPath));
  const directories = (dirs: string[]) => dirs.map(d => {
    const dir = checkedDirectory(d);
    if (!dir || dir === path.parse(dir).root) throw new Error('Invalid offline workspace.');
    return dir;
  });
  const write = directories([tmp, ...opts.write ?? []]);
  const read = directories([tools, cwd, ...opts.read ?? [], ...write]);
  const env = {
    PATH: offlinePath(tools),
    HOME: tmp, TMPDIR: tmp, CODEX_HOME: path.join(tmp, '.codex-home'),
    LANG: 'en_US.UTF-8', CI: '1', NO_COLOR: '1', npm_config_offline: 'true',
    ...offlineGit,
  };
  const system = ['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/share', '/usr/libexec',
    '/usr/local/bin', '/usr/local/lib', '/opt/homebrew/bin', '/opt/homebrew/opt', '/opt/homebrew/lib', '/opt/homebrew/Cellar'];
  let cmd: string;
  let args: string[] = [];
  if (process.platform === 'darwin') {
    // The system Git shim otherwise follows the user's Xcode selection outside the read boundary.
    const developer = '/Library/Developer/CommandLineTools';
    if (fs.existsSync(path.join(developer, 'usr/bin/git'))) Object.assign(env, { DEVELOPER_DIR: developer });
    cmd = '/usr/bin/sandbox-exec';
    const paths = (list: string[], prefix: string) => list.map((d, i) => {
      const name = prefix + i;
      args.push('-D', name + '=' + d);
      return `(subpath (param "${name}"))`;
    }).join(' ');
    const allowRead = paths([...read, ...system, '/System', '/dev', developer,
      '/private/var/db/timezone', '/private/etc/localtime'], 'READ');
    const allowWrite = paths(write, 'WRITE');
    const git = paths([path.join(cwd, '.git')], 'GIT');
    const policy = `(version 1)
(allow default)
(deny network*)
(deny file-read*)
(allow file-read-metadata)
(allow file-read* (literal "/") ${allowRead})
(deny file-write*)
(allow file-write* ${allowWrite} (literal "/dev/null"))
(deny file-write* ${git})`;
    args.push('-p', policy, opts.cmd, ...opts.args);
  } else if (process.platform === 'linux' && fs.existsSync('/usr/bin/bwrap')) {
    cmd = '/usr/bin/bwrap';
    args = ['--unshare-all', '--die-with-parent', '--new-session', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
    for (const d of new Set(['/usr', '/bin', '/lib', '/lib64', '/sbin', ...read])) {
      if (fs.existsSync(d)) args.push('--ro-bind', d, d);
    }
    for (const d of write) args.push('--bind', d, d);
    const git = path.join(cwd, '.git');
    if (fs.existsSync(git)) args.push('--ro-bind', git, git);
    args.push('--chdir', cwd, '--', opts.cmd, ...opts.args);
  } else {
    throw new Error('Offline verification requires macOS Seatbelt or Linux with /usr/bin/bwrap.');
  }
  return { cmd, args, cwd, env };
}

export async function runOffline(opts: OfflineOptions) {
  return executeOffline(opts);
}

// Only trusted track checks receive the Core override. External workflow probes,
// harnesses and Docker processes keep their own isolated environments.
export async function runTrackOffline(opts: OfflineOptions) {
  return executeOffline(opts, configuredPython());
}

async function executeOffline(opts: OfflineOptions, python?: string) {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-worker-'));
  try {
    const { cmd, args, cwd, env } = offlineCommand(opts, tmp);
    const childEnv = python ? { ...env, DAYTWOBENCH_PYTHON: python } : env;
    return await spawnManaged({ cmd, args, cwd, env: childEnv, stdin: opts.stdin, timeoutMs: opts.timeoutMs,
      captureLimit: opts.captureLimit ?? offlineCaptureLimit, abortSignal: opts.abortSignal });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Only an absolute command from a validated binding can reach this function.
// Use the same OS-level filesystem and network boundary as offline graders.
export async function runOfflineProbe(opts: {
  file: string; args: string[]; timeoutMs: number; read: string[];
  env: Record<string, string>; binDirs: string[]; abortSignal?: AbortSignal;
}): Promise<ProbeFailure | null> {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-tool-probe-'));
  try {
    const launch = offlineCommand({
      cmd: opts.file, args: opts.args, cwd: tmp, read: opts.read, timeoutMs: opts.timeoutMs,
    }, tmp);
    const env = { ...launch.env, ...opts.env, PATH: [...opts.binDirs, launch.env.PATH].join(path.delimiter) };
    // Use the managed process group, but never surface a probe's private output.
    const result = await spawnManaged({ ...launch, env, timeoutMs: opts.timeoutMs,
      captureLimit: 32 * 1024, failOnOverflow: true, abortSignal: opts.abortSignal });
    if (result.timedOut) return 'timed_out';
    return result.exitCode === 0 && !result.cancelled ? null : 'failed';
  } catch { return 'offline_unavailable'; }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
