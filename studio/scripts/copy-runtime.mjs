import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

for (const file of ['forge/forge-cli.mjs', 'forge/forge-cli.d.mts', 'grader/site-client.mjs']) {
  mkdirSync(dirname('dist/' + file), { recursive: true });
  copyFileSync('src/' + file, 'dist/' + file);
}

// A promoted release has no source tree from which doctor could infer missing modules.
const modules = readdirSync('dist', { recursive: true }).filter(name => /\.m?js$/.test(name)).sort();
writeFileSync('dist/runtime-files.json', JSON.stringify(modules) + '\n');
