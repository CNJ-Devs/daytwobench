import fs from 'node:fs';
import path from 'node:path';
import { comment, readForge, readReworkForge, updateForge, updateReworkForge, type Issue, type PullRequest } from './forge-cli.mjs';

export interface ForgeBinding { root: string; rework: boolean }
export interface ForgeEntry {
  channel: 'forge_issue' | 'forge_pr';
  number: number;
  index: number;
  createdAt: string;
  message: string;
  labels?: string[];
}

const issueText = (issue: Issue) => [issue.title, issue.body].filter(Boolean).join('\n\n');

// One cursor per thread, private to the active arm. The CLI publishes by rename,
// so check the path, not a file descriptor or a watch on the original inode.
export function forgeConversation({ root, rework }: ForgeBinding) {
  const read = rework ? readReworkForge : readForge;
  const update = rework ? updateReworkForge : updateForge;
  const file = path.join(root, rework ? '' : 'state', 'issues.json');
  const positions = new Map<string, number>();
  const replies = new Set<string>();
  let previous: fs.Stats | undefined;

  function poll(retry = true): ForgeEntry[] {
    const stat = fs.lstatSync(file);
    if (previous && previous.ino === stat.ino && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size) return [];
    let db;
    try { db = read(root); }
    catch (error) {
      // A concurrent rename can invalidate the CLI's check between lstat and
      // open. Retry the entire validated read only for a different generation.
      if (retry && fs.lstatSync(file).ino !== stat.ino) return poll(false);
      throw error;
    }
    const entries: ForgeEntry[] = [];
    function visit(item: Issue | PullRequest) {
      const issue = 'id' in item;
      const channel = issue ? 'forge_issue' : 'forge_pr';
      const number = issue ? item.id : item.number;
      const key = channel + '/' + number;
      const start = positions.get(key);
      if (previous) {
        if (issue && start === undefined) {
          entries.push({ channel, number, index: -1, createdAt: item.createdAt, message: issueText(item), labels: item.labels });
        }
        if (item.comments.length < (start ?? 0)) throw new Error('Forge comment history was truncated.');
        for (let index = start ?? 0; index < item.comments.length; index++) {
          if (replies.delete(key + '/' + index)) continue;
          const { body: message, createdAt } = item.comments[index];
          entries.push({ channel, number, index, message, createdAt });
        }
      }
      positions.set(key, item.comments.length);
    }
    db.issues.forEach(visit);
    db.pullRequests.forEach(visit);
    previous = stat;
    // Stable collection order breaks timestamp ties, including creation before comments.
    return entries.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  function reply(entry: ForgeEntry, body: string) {
    const { channel, number, index, createdAt, message } = entry;
    const position = update(root, db => {
      const item = channel === 'forge_issue' ? db.issues.find(i => i.id === number) : db.pullRequests[number - 1];
      const source = index === -1 && item && 'id' in item
        ? { createdAt: item.createdAt, body: issueText(item) } : item?.comments[index];
      if (!item || source?.createdAt !== createdAt || source.body !== message) throw new Error('The Forge request changed.');
      return comment(item, body).comments.length - 1;
    });
    // Only ignore the exact slot assigned under the writer lock. Other comments
    // may have landed between the last poll and this transaction.
    replies.add(channel + '/' + number + '/' + position);
  }

  poll(); // Baseline includes all host tickets and earlier conversations.
  return { poll, reply };
}
