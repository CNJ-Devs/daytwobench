import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Compare names only. Never open session contents or follow links into another home.
export function sessionFiles(home = path.join(os.homedir(), '.codex')) {
  const dir = path.join(home, 'sessions');
  const files = new Set<string>();
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return files;
  function visit(folder: string) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) files.add(file);
    }
  }
  visit(dir);
  return files;
}
