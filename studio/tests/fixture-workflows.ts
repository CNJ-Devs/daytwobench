import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolStore } from '../src/core/tools.js';
import { WorkflowStore } from '../src/adapters/declarative.js';
import { ADAPTER_LIST } from '../src/adapters/registry.js';

export const fixtures = fileURLToPath(new URL('./fixtures/workflows/', import.meta.url));
export const fixtureIds = ['fixture-alpha', 'fixture-beta', 'fixture-cli', 'fixture-gamma'];
export const fixtureAdapters = () => [...ADAPTER_LIST, ...new WorkflowStore(fixtures, fixtures).list()];

export function installFixtures(root: string, ids = fixtureIds) {
  for (const id of ids) {
    const target = path.join(root, 'workflows/custom', id);
    if (!fs.existsSync(target)) fs.cpSync(path.join(fixtures, id), target, { recursive: true });
  }
  if (ids.includes('fixture-cli')) bindFixture(root);
}

export function bindFixture(root: string) {
  const bin = path.join(root, 'tool-input');
  fs.mkdirSync(bin, { recursive: true });
  const command = path.join(bin, 'setup-demo');
  fs.writeFileSync(command, [
    '#!/bin/sh', 'set -eu', 'test "$DEMO_OFFLINE" = 1',
    'test -x "$DEMO_BIN/setup-demo"', 'case "$1" in',
    '  --version) exit 0 ;;',
    '  init) test "$2" = "project name" && test "$3" = \'literal;$DEMO_OFFLINE\' || exit 2',
    '    test -z "${CODEX_HOME:-}" && test -z "${OPENAI_API_KEY:-}" || exit 3',
    '    test -d "$HOME" && test -d "$XDG_CONFIG_HOME" || exit 4',
    '    printf "%s" "$2" > "$XDG_CACHE_HOME/step" ;;',
    '  finish) cat "$XDG_CACHE_HOME/step" > setup-result.txt ;;',
    '  *) exit 5 ;;', 'esac', '',
  ].join('\n'), { mode: 0o700 });
  new ToolStore(root).set('setup-demo', bin);
  return command;
}
