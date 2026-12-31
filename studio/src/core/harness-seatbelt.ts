import { unsafeProcessPath } from './patterns.js';
import { offlineGit } from './git.js';
import { turnWorkspace } from '../forge/boundary.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { TurnOptions } from './harness.js';
import type { ExternalHarnessDefinition } from './harness-registry.js';
import { hostProgram } from './harness-registry.js';
import { spawnManaged } from './process.js';
import { checkedDirectory, readLocalFile } from './safe-files.js';
import { StaticToolEnv } from './workflow-runtime.js';
import { overlap } from './tools.js';
import { requireValid } from './packs.js';

// There is no host loopback exception. Only a fully offline CLI can use this path.
// Provider-backed external agents must use the networkless Docker stdio bridge.
export async function runOfflineAgent(spec: ExternalHarnessDefinition, opts: TurnOptions, arm: string,
  onLine: (line: string) => void, onError: (line: string) => void) {
  const program = hostProgram(spec);
  requireValid(process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec') && program &&
    spec.protocol === 'offline' && !opts.provider && !opts.docker, 'Use Docker for this harness.');
  const repo = checkedDirectory(opts.cwd);
  const armDir = checkedDirectory(arm);
  requireValid(repo && armDir && checkedDirectory(path.join(repo, '.git')), 'Missing offline workspace.');
  const workspace = turnWorkspace(armDir, repo, opts);
  const { readOnly } = workspace;
  const tools = (opts.toolBoundary?.readOnlyDirs ?? []).map(dir => {
    requireValid(checkedDirectory(dir) === dir && !overlap(dir, armDir) && !overlap(dir, repo));
    return dir;
  });
  const runtime: Record<string, string> = { ...StaticToolEnv.parse(opts.toolBoundary?.staticEnv ?? {}) };
  const read = [repo, ...tools, path.dirname(fs.realpathSync(process.execPath))];
  const exactRead = [program.binary];
  const write = readOnly ? [] : [repo];
  const immutable = [path.join(repo, '.git')];
  if (!readOnly) {
    const { state: data, cli, pin, env } = workspace;
    requireValid(checkedDirectory(data) === data && opts.env?.FORGE_STORE_PATH === env.FORGE_STORE_PATH &&
      opts.env.FORGE_CLI === cli && readLocalFile(cli, 1024 * 1024) &&
      opts.addDirs?.length === 1 && opts.addDirs[0] === data);
    if (pin) immutable.push(pin);
    Object.assign(runtime, env);
    exactRead.push(cli);
    immutable.push(cli);
    read.push(data);
    write.push(data);
  }
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value && tools.includes(value)) Object.assign(runtime, StaticToolEnv.parse({ [key]: 'bound' }), { [key]: value });
  }
  const home = readOnly ? fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-harness-qa-')) :
    checkedDirectory(path.join(workspace.pin ? workspace.root : armDir, '.harness-home'), true)!;
  try {
    // Allow system loaders, toolchain libraries and timezone data without granting access to a personal home.
    const system = ['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/libexec', '/usr/share', '/System', '/dev',
      '/Library/Developer/CommandLineTools', '/usr/local/lib', '/opt/homebrew/Cellar', '/opt/homebrew/lib', '/opt/homebrew/opt',
      '/private/var/db/timezone', '/private/etc/localtime'];
    const args: string[] = [];
    const paths = (dirs: string[], prefix: string, filter = 'subpath') => dirs.map((dir, index) => {
      requireValid(dir !== '/' && path.isAbsolute(dir) && !unsafeProcessPath.test(dir));
      const name = prefix + index;
      args.push('-D', name + '=' + dir);
      return '(' + filter + ' (param "' + name + '"))';
    }).join(' ');
    const policy = [
      '(version 1)', '(allow default)', '(deny network*)', '(deny file-read*)', '(allow file-read-metadata)',
      '(allow file-read* (literal "/") ' + paths([...read, ...system, home], 'R') + ' ' + paths(exactRead, 'X', 'literal') + ')',
      '(deny file-write*)', '(allow file-write* (literal "/dev/null") ' + paths([...write, home], 'W') + ')',
      '(deny file-write* ' + paths(immutable, 'I') + ')',
    ].join('\n');
    const argv = [...spec.args, ...(opts.resumeThreadId ? spec.resumeArgs : [])].map(a =>
      a.replaceAll('{{model}}', opts.model).replaceAll('{{sessionId}}', opts.resumeThreadId ?? ''));
    const bins = (opts.env?.PATH ?? '').split(path.delimiter).filter(dir => tools.includes(dir));
    return await spawnManaged({ cmd: '/usr/bin/sandbox-exec', args: [...args, '-p', policy, program.binary, ...argv], cwd: repo,
      env: { ...runtime, HOME: home, TMPDIR: home, LANG: 'en_US.UTF-8', CI: '1', NO_COLOR: '1', npm_config_offline: 'true',
        CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex'),
        XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'),
        XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state'),
        PATH: [...bins, path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
        ...offlineGit },
      stdin: opts.prompt, timeoutMs: opts.timeoutSec > 0 ? opts.timeoutSec * 1000 : undefined, idleStallMinutes: opts.idleStallMinutes,
      abortSignal: opts.abortSignal, captureLimit: 8192, onStdoutLine: onLine, onStderrLine: onError });
  } finally {
    if (readOnly) fs.rmSync(home, { recursive: true, force: true });
  }
}
