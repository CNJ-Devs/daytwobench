import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The test CLI only serves a bundled catalog. It cannot execute prompts or access a provider.
export function installCatalogFixture(options: { realDocker?: boolean } = {}) {
  const original = process.env.PATH;
  const bin = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-catalog-'));
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
  const models = [
    ['gpt-6.3-astra', 'GPT-6.3-Astra', 7],
    ['gpt-6.2-sol', 'GPT-6.2-Sol', 6],
    ['gpt-6-luna', 'GPT-6-Luna', 5],
    ['small-fixture', 'Small fixture', 2],
  ].map(([slug, display_name, size]) => ({
    slug, display_name, visibility: 'list', default_reasoning_level: 'low',
    supported_reasoning_levels: levels.slice(0, Number(size)).map(effort => ({ effort })),
    ...(size === 2 ? {} : {
      service_tiers: [{ id: 'priority', name: 'Fast' }], default_reasoning_summary: 'none',
      support_verbosity: true, default_verbosity: 'low',
    }),
  }));
  fs.writeFileSync(path.join(bin, 'codex'), [
    '#!/bin/sh', 'if [ "$*" = "--version" ]; then echo "codex 1.2.3"; exit 0; fi', '[ "$*" = "debug models --bundled" ] || exit 64',
    '[ "$HOME/.codex-home" = "$CODEX_HOME" ] || exit 65',
    "printf '%s\\n' '" + JSON.stringify({ models }) + "'", '',
  ].join('\n'), { mode: 0o700 });
  // Discovery must not run a developer's installed clients or inspect their daemon.
  for (const name of ['claude', 'opencode', 'agy', 'cursor-agent']) {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n[ "$*" = "--version" ] || exit 64\necho "fixture 1.2.3"\n', { mode: 0o700 });
  }
  if (!options.realDocker) fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 69\n', { mode: 0o700 });
  process.env.PATH = bin + path.delimiter + (original ?? '');
  return () => {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
    fs.rmSync(bin, { recursive: true, force: true });
  };
}
