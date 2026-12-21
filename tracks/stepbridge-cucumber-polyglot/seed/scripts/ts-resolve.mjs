import { register } from 'node:module';

const hookSource = `
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'regexp-match-indices') {
    const shim = \`
export default function execWithIndices(re, input) {
  const flags = re.flags.includes('d') ? re.flags : re.flags + 'd';
  return new RegExp(re.source, flags).exec(input);
}
\`;
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(shim) };
  }
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (context.parentURL && context.parentURL.startsWith('file://') && (specifier.startsWith('./') || specifier.startsWith('../'))) {
      const baseDir = path.dirname(fileURLToPath(context.parentURL));
      const base = path.resolve(baseDir, specifier);
      const candidates = [];
      if (specifier.endsWith('.js')) {
        candidates.push(base.slice(0, -3) + '.ts', base.slice(0, -3) + '.mts');
      }
      candidates.push(base + '.ts', base + '.mts', base + '.tsx', path.join(base, 'index.ts'), path.join(base, 'index.tsx'));
      for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    }
    throw err;
  }
}
`;

register(`data:text/javascript,${encodeURIComponent(hookSource)}`);
