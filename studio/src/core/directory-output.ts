import { sensitivePath } from './patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { checkedDirectory } from './safe-files.js';
import { requireValid } from './packs.js';

export function outputPath(location: string) {
  const absolute = path.resolve(location);
  requireValid(location.trim() && !/[\x00-\x1f\x7f\\]/.test(location) && absolute !== path.parse(absolute).root &&
    !sensitivePath(absolute),
  'Choose a dedicated, non-personal output directory.');
  return absolute;
}

// Prepare a complete tree next to its destination. Never merge with existing
// files or follow a link supplied in place of the target or one of its parents.
export function createDirectoryOutput<T>(location: string, build: (stage: string) => T): T {
  const absolute = outputPath(location);
  const parent = checkedDirectory(path.dirname(absolute), true)!;
  const target = path.join(parent, path.basename(absolute));
  const old = fs.lstatSync(target, { throwIfNoEntry: false });
  requireValid(!old || old.isDirectory() && !fs.readdirSync(target).length, 'Choose an empty or new output directory.');
  const stage = fs.mkdtempSync(path.join(parent, '.d2b-out-'));
  try {
    const result = build(stage);
    const current = fs.lstatSync(target, { throwIfNoEntry: false });
    requireValid(checkedDirectory(parent) === parent && current?.dev === old?.dev && current?.ino === old?.ino &&
      (!current || current.isDirectory() && !fs.readdirSync(target).length), 'The target changed during export.');
    fs.renameSync(stage, target);
    return result;
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}
