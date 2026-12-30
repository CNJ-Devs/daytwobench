import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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

// One history per thread, private to the active arm. The CLI publishes by rename,
// so check the path, not a file descriptor or a watch on the original inode.
export function forgeConversation({ root, rework }: ForgeBinding) {
  const read = rework ? readReworkForge : readForge;
  const update = rework ? updateReworkForge : updateForge;
  const file = path.join(root, rework ? '' : 'state', 'issues.json');
  const histories = new Map<string, Issue['comments']>();
  const requests = new Map<number, ForgeEntry>();
  const requeued = new Set<ForgeEntry>();
  const replied = new WeakSet<ForgeEntry>();
  let previous: fs.Stats | undefined;

  function requeue(entry: ForgeEntry) {
    if (!replied.has(entry)) requeued.add(entry);
  }

  function takeRequeued() {
    // A write during backoff may have replaced an interrupted request.
    const entries = [...requeued].filter(entry => {
      if (entry.index === -1) return requests.get(entry.number) === entry;
      const current = histories.get(entry.channel + '/' + entry.number)?.[entry.index];
      return current?.body === entry.message && current.createdAt === entry.createdAt;
    });
    requeued.clear();
    return entries;
  }

  function poll(retries = 3): ForgeEntry[] {
    const stat = fs.lstatSync(file);
    if (previous && previous.ino === stat.ino && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size) return takeRequeued();
    let db;
    try { db = read(root); }
    catch (error) {
      // A concurrent rename can invalidate the CLI's check between lstat and
      // open. Retry the entire validated read only for a different generation.
      if (retries > 0 && fs.lstatSync(file).ino !== stat.ino) return poll(retries - 1);
      throw error;
    }
    const entries: ForgeEntry[] = [];
    function visit(item: Issue | PullRequest) {
      const issue = 'id' in item;
      const channel = issue ? 'forge_issue' : 'forge_pr';
      const number = issue ? item.id : item.number;
      const key = channel + '/' + number;
      const prior = histories.get(key);
      if (previous) {
        // Only issues opened during this conversation are editable requests.
        if (issue && (!prior || requests.has(number))) {
          const entry: ForgeEntry = { channel, number, index: -1, createdAt: item.createdAt, message: issueText(item), labels: item.labels };
          if (!isDeepStrictEqual(requests.get(number), entry)) {
            requests.set(number, entry);
            entries.push(entry);
          }
        }
        if (item.comments.length < (prior?.length ?? 0)) throw new Error('Forge comment history was truncated.');
        for (let index = 0; index < item.comments.length; index++) {
          const { body: message, createdAt } = item.comments[index];
          if (prior?.[index]?.body === message && prior[index].createdAt === createdAt) continue;
          entries.push({ channel, number, index, message, createdAt });
        }
      }
      histories.set(key, item.comments);
    }
    db.issues.forEach(visit);
    db.pullRequests.forEach(visit);
    previous = stat;
    // Stable collection order breaks timestamp ties, including creation before comments.
    return takeRequeued().concat(entries).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  function reply(entry: ForgeEntry, body: string) {
    const { channel, number, index, createdAt, message } = entry;
    const posted = update(root, db => {
      const item = channel === 'forge_issue' ? db.issues.find(i => i.id === number) : db.pullRequests[number - 1];
      if (index === -1 && item && 'id' in item && item.createdAt === createdAt) {
        // Recheck under the writer lock. The next poll will route the new revision.
        if (issueText(item) !== message || !isDeepStrictEqual(item.labels, entry.labels)) return;
      } else if (!item || item.comments[index]?.createdAt !== createdAt || item.comments[index].body !== message) {
        throw new Error('The Forge request changed.');
      }
      const { comments } = comment(item, body);
      return { index: comments.length - 1, reply: comments.at(-1)! };
    });
    // Fill only the exact reply. Concurrent comments leave gaps for the next
    // poll, and a replacement in the same slot must match both body and time.
    if (posted) {
      histories.get(channel + '/' + number)![posted.index] = posted.reply;
      replied.add(entry);
      requeued.delete(entry);
    }
  }

  poll(); // Baseline includes all host tickets and earlier conversations.
  return { poll, reply, requeue };
}
