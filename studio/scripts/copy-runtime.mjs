import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { build } from 'esbuild';

const options = {
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external: ['node:*'],
};
// Sandboxes receive just this executable, without Studio's node_modules.
const cli = 'dist/forge/forge-cli.mjs';
await build({ ...options, entryPoints: ['src/forge/forge-cli.mjs'], outfile: cli });
chmodSync(cli, 0o755);

// Keep the host dependencies in the fingerprinted release tree.
// adm-zip is CJS and calls require() for Node built-ins; expose createRequire inside the ESM bundle.
await build({
  ...options,
  entryPoints: ['src/core/parsers.ts'],
  outfile: 'dist/core/parsers.js',
  sourcemap: true,
  banner: { js: "import { createRequire as __d2bCreateRequire } from 'node:module'; const require = __d2bCreateRequire(import.meta.url);" },
});

if (existsSync('src/core/exogent-discovery.ts')) {
  await build({
    ...options,
    external: [
      'node:*',
      './codex-home.js',
      './hash.js',
      './process.js',
      './public-output.js',
    ],
    plugins: [
      {
        name: 'slim-exogent-pkg',
        setup(b) {
          b.onLoad({ filter: /exogent[\\/]package\.json$/ }, ({ path: file }) => {
            const { name, version } = JSON.parse(readFileSync(file, 'utf8'));
            return { contents: JSON.stringify({ name, version }), loader: 'json' };
          });
        },
      },
    ],
    entryPoints: ['src/core/exogent-discovery.ts'],
    outfile: 'dist/core/exogent-discovery.js',
    sourcemap: true,
  });
  const bundled = readFileSync('dist/core/exogent-discovery.js', 'utf8');
  writeFileSync(
    'dist/core/exogent-discovery.js',
    bundled.replace(/^\/\/ .*node_modules\/.*$/gm, '// [bundled]'),
  );
}

for (const file of ['forge/forge-cli.d.mts', 'grader/site-client.mjs']) {
  mkdirSync(dirname('dist/' + file), { recursive: true });
  copyFileSync('src/' + file, 'dist/' + file);
}

// A promoted release has no source tree from which doctor could infer missing modules.
const modules = readdirSync('dist', { recursive: true }).filter(name => /\.m?js$/.test(name)).sort();
writeFileSync('dist/runtime-files.json', JSON.stringify(modules) + '\n');
