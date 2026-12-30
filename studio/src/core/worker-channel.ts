import { releaseIdPattern, sha256Pattern, slugPattern } from './patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { z } from 'zod';
import { checkedDirectory, readStored, writeLocalFile } from './safe-files.js';
import { hashBuffer } from './hash.js';
import { livePid } from './ownership-lock.js';
import { assertSafeId } from './tracks.js';
import type { RunStore } from './store.js';

const metadata = z.object({
  socketPath: z.string().max(79), releaseId: z.string().regex(releaseIdPattern),
  startedAt: z.string().datetime(), cancelToken: z.string().regex(sha256Pattern), pid: z.number().int().positive()
}).strict();
type Metadata = z.infer<typeof metadata>;
const frame = z.object({
  token: z.string().regex(sha256Pattern),
  op: z.enum(['ping', 'cancel', 'cancel_arm', 'pause', 'pause_arm', 'resume', 'resume_arm']),
  armId: z.string().regex(slugPattern).optional(),
  maxTotalTokens: z.number().int().positive().safe().optional(),
}).strict().refine(({ op, armId, maxTotalTokens }) =>
  op.endsWith('_arm') === (armId !== undefined) && (maxTotalTokens === undefined || op.startsWith('resume')));
type Operation = z.infer<typeof frame>['op'];
export function socketPath(root: string, id: string) {
  assertSafeId(id, 'run');
  // Unix socket names have a short byte limit. Device and inode also make aliases of one workspace converge.
  const stat = fs.statSync(root);
  return '/tmp/d2b-' + hashBuffer(stat.dev + ':' + stat.ino).slice(0, 8) + '/' + hashBuffer(id).slice(0, 16) + '.sock';
}
function privateDir(socket: string, create = false) {
  const dir = checkedDirectory(path.dirname(socket), create);
  if (!dir) return false;
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o700) throw new Error('Unsafe worker socket directory.');
  return true;
}
function socketExists(file: string, unpublished = false) {
  if (!privateDir(file)) return false;
  const s = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!s) return false;
  if (!s.isSocket() || s.uid !== process.getuid?.() || (!unpublished && (s.mode & 0o777) !== 0o600)) throw new Error('Unsafe worker socket.');
  return true;
}
const workerPath = (store: RunStore, id: string) => path.join(store.runDir(id), 'worker.json');
export function workerRecord(store: RunStore, id: string) {
  const m = readStored<Metadata | undefined>(metadata.optional(), workerPath(store, id), 2048, undefined);
  if (!m) return;
  if (m.socketPath !== socketPath(path.dirname(store.runsRoot), id)) throw new Error('Worker does not belong to this data directory.');
  return m;
}
export function hasWorker(store: RunStore, id: string) {
  const m = workerRecord(store, id);
  return !!(m && livePid(m.pid) && socketExists(m.socketPath));
}
export async function contactWorker(store: RunStore, id: string, op: Operation = 'ping', armId?: string, maxTotalTokens?: number) {
  const m = workerRecord(store, id);
  if (!m || !socketExists(m.socketPath)) return false;
  return new Promise<boolean>((resolve, reject) => {
    const sock = net.createConnection(m.socketPath);
    let data = '';
    // A continuation verifies the retained Git and Forge history before accepting.
    sock.setTimeout(op.startsWith('resume') ? 120000 : 1800, () => sock.destroy(new Error('Worker did not respond.')));
    sock.on('connect', () => sock.write(JSON.stringify({ token: m.cancelToken, op, armId, maxTotalTokens }) + '\n'));
    sock.setEncoding('utf8');
    sock.on('data', chunk => {
      data += chunk;
      if (data.length > 128) sock.destroy(new Error('Invalid worker response.'));
    });
    sock.on('end', () => resolve(data === 'ok\n'));
    sock.on('error', (err: NodeJS.ErrnoException) => {
      if (['ECONNREFUSED', 'ENOENT'].includes(err.code ?? '')) resolve(false);
      else reject(new Error('The worker could not confirm the request.'));
    });
  });
}

export function clearDeadWorker(store: RunStore, id: string) {
  const m = workerRecord(store, id);
  if (!m) return;
  if (livePid(m.pid)) throw new Error('Worker ownership is still active.');
  if (socketExists(m.socketPath)) fs.unlinkSync(m.socketPath);
  fs.unlinkSync(workerPath(store, id));
}
export function orphanSocketExists(store: RunStore, id: string) {
  return socketExists(socketPath(path.dirname(store.runsRoot), id), true);
}

// The dispatcher holds .owner.lock through the child's bind and acknowledgement.
export async function clearOrphanSocket(store: RunStore, id: string) {
  const file = socketPath(path.dirname(store.runsRoot), id);
  // The process may have stopped between listen and chmod. The private
  // parent, file type, UID and refused connection are still mandatory.
  if (!socketExists(file, true)) return;
  const before = fs.lstatSync(file);
  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection(file);
    socket.setTimeout(1800, () => socket.destroy(new Error('Worker socket probe timed out.')));
    socket.once('connect', () => socket.destroy(new Error('A worker already owns this run.')));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve();
      else reject(error);
    });
  });
  if (!socketExists(file, true)) return;
  const after = fs.lstatSync(file);
  if (after.dev !== before.dev || after.ino !== before.ino || workerRecord(store, id)) throw new Error('Worker ownership changed.');
  fs.unlinkSync(file);
}

export async function openChannel(store: RunStore, id: string, releaseId: string,
  handle: (op: Operation, armId?: string, maxTotalTokens?: number) => boolean) {
  const file = socketPath(path.dirname(store.runsRoot), id);
  privateDir(file, true);
  if (workerRecord(store, id)) throw new Error('A worker already owns this run.');
  await clearOrphanSocket(store, id);
  const cancelToken = randomBytes(32).toString('hex');
  const server = net.createServer(sock => {
    let data = '';
    sock.setTimeout(2000, () => sock.destroy());
    sock.setEncoding('utf8');
    sock.on('error', () => sock.destroy());
    sock.on('data', chunk => {
      data += chunk;
      if (data.length > 512) return sock.destroy();
      if (!data.includes('\n')) return;
      let accepted = false;
      try {
        const { token, op, armId, maxTotalTokens } = frame.parse(JSON.parse(data));
        if (timingSafeEqual(Buffer.from(token), Buffer.from(cancelToken))) {
          accepted = maxTotalTokens === undefined ? handle(op, armId) : handle(op, armId, maxTotalTokens);
        }
      } catch { /* Reject malformed frames without echoing input. */ }
      sock.removeAllListeners('data');
      sock.end(accepted ? 'ok\n' : 'no\n');
    });
  });
  server.listen(file);
  await once(server, 'listening');
  try {
    fs.chmodSync(file, 0o600);
    const record: Metadata = { socketPath: file, cancelToken, releaseId, startedAt: new Date().toISOString(), pid: process.pid };
    writeLocalFile(workerPath(store, id), JSON.stringify(metadata.parse(record)) + '\n');
  } catch (error) { server.close(); throw error; }
  return async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (workerRecord(store, id)?.cancelToken === cancelToken) fs.unlinkSync(workerPath(store, id));
  };
}
