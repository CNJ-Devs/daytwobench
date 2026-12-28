import { probeTimeout } from './process.js';
import { asciiControl, dependencyPattern } from './patterns.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Finding, Requirements } from './compatibility.js';

export function offlinePath(tools = path.dirname(fs.realpathSync(process.execPath))) {
  return [tools, '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin'].join(path.delimiter);
}

export function locateProgram(name: string, search = process.env.PATH ?? '') {
  if (!dependencyPattern.test(name)) return;
  for (const entry of search.split(path.delimiter).filter(p => path.isAbsolute(p))) {
    try {
      const file = path.join(entry, name);
      fs.accessSync(file, fs.constants.X_OK);
      const stat = fs.statSync(file);
      if (stat.isFile()) return { file, stat };
    } catch { /* Continue to the next installation. */ }
  }
}

// Pin, preflight and launch the same host CLI before applying arm-specific paths.
export const hostBinary = (name: string) => locateProgram(name) ??
  (name === 'codex' ? locateProgram(name, path.dirname(process.execPath)) : undefined);
export const executable = (name: string) => hostBinary(name)?.file;

// The benchmark's py-run scripts accept an interpreter, never a shell command.
// This opt-in does not extend the offline sandbox's readable or writable paths.
export function configuredPython(): string | undefined {
  const value = process.env.DAYTWOBENCH_PYTHON;
  if (value === undefined) return;
  const name = path.basename(value);
  const invalid = () => new Error('DAYTWOBENCH_PYTHON must name an executable Python interpreter without arguments.');
  if (!/^(?:python|pypy)(?:3(?:\.\d+)?)?$/.test(name) || asciiControl.test(value) ||
      (name !== value && !path.isAbsolute(value))) throw invalid();
  const file = name === value ? locateProgram(name, offlinePath())?.file : value;
  if (!file) throw invalid();
  try {
    fs.accessSync(file, fs.constants.X_OK);
    if (!fs.statSync(file).isFile()) throw invalid();
  } catch { throw invalid(); }
  return file;
}

function hostPython(until?: number) {
  let python: string | undefined;
  try { python = configuredPython() ?? locateProgram('python3', offlinePath())?.file; } catch { return; }
  if (!python) return;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-host-probe-'));
  try {
    return execFileSync(python, ['-IS', '-c', 'import sys;print(*sys.version_info[:2])'], {
      cwd, env: { HOME: cwd, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
      timeout: probeTimeout(3000, until), killSignal: 'SIGKILL',
      maxBuffer: 100, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().replace(' ', '.');
  } catch { return; }
  finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}

export function hostFindings(requirements?: Requirements, until?: number,
  image?: { tools: Set<string>; node: number; python: string }): Finding[] {
  const issues: Finding[] = [];
  if (!requirements) return issues;
  for (const name of requirements.hostTools ?? []) {
    const found = image ? dependencyPattern.test(name) && image.tools.has(name) : locateProgram(name, offlinePath());
    if (!found) issues.push({ code: 'host_tool', detail: name });
  }
  if (requirements.minNodeMajor && (image?.node ?? Number(process.versions.node.split('.')[0])) < requirements.minNodeMajor) {
    issues.push({ code: 'node_version', detail: String(requirements.minNodeMajor) });
  }
  const required = requirements.minPythonMinor;
  if (required) {
    const version = image ? image.python : hostPython(until);
    const [major, minor] = required.split('.').map(Number);
    const [x, y] = (version ?? '').split('.').map(Number);
    if (!/^\d+\.\d+$/.test(required) || !version || !/^\d+\.\d+$/.test(version) || !(x > major || (x === major && y >= minor))) {
      issues.push({ code: 'python_version', detail: required });
    }
  }
  return issues;
}
