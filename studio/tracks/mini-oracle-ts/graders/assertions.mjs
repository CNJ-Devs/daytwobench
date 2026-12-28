import path from 'node:path';
import { pathToFileURL } from 'node:url';

const loadFresh = async (filePath) => import(`${pathToFileURL(filePath).href}?v=${Date.now()}-${Math.random()}`);

async function runCheck(id, taskId, fn) {
  try {
    await fn();
    return { id, taskId, passed: true, message: 'OK' };
  } catch (err) {
    return { id, taskId, passed: false, message: err?.message ?? String(err) };
  }
}

function assertEq(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function storedBatchEntries(stored) {
  if (Array.isArray(stored)) return stored;
  if (stored && typeof stored === 'object' && Array.isArray(stored.entries)) return stored.entries;
  throw new Error(`stored batch must be an entry array or object with an entries array, got ${JSON.stringify(stored)}`);
}

export async function runTaskAssertions({ repoDir, taskId, evaluatedAtTaskId = taskId }) {
  let storePromise, ledgerPromise;
  const getStore = () => (storePromise ??= loadFresh(path.join(repoDir, 'src', 'store.mjs')));
  const getLedger = () => (ledgerPromise ??= loadFresh(path.join(repoDir, 'src', 'ledger.mjs')));

  if (taskId === 'task-01') {
    return Promise.all([
      runCheck('01A', taskId, async () => {
        const [storeMod, ledgerMod] = await Promise.all([getStore(), getLedger()]);
        const s = storeMod.createLedgerStore();
        const r = ledgerMod.postBatch(s, 'b-empty', []);
        assertEq(r.ok, false, 'empty ok');
        assertEq(r.status, 400, 'empty status');
        assertEq(r.errorCode, 'EMPTY_BATCH', 'empty errorCode');
      }),
      runCheck('01B', taskId, async () => {
        const [storeMod, ledgerMod] = await Promise.all([getStore(), getLedger()]);
        const s = storeMod.createLedgerStore();
        const tooMany = Array.from({ length: 51 }, (_, i) => ({ id: `e${i}`, amountCents: 10 }));
        const r = ledgerMod.postBatch(s, 'b-big', tooMany);
        assertEq(r.ok, false, 'big ok');
        assertEq(r.status, 400, 'big status');
        assertEq(r.errorCode, 'BATCH_TOO_LARGE', 'big errorCode');
        for (const size of [2, 50]) {
          const store = storeMod.createLedgerStore();
          const entries = Array.from({ length: size }, (_, i) => ({
            id: 'entry-' + (size - i), amountCents: 100 + i, currency: 'eur',
            source: i % 2 ? 'imported' : 'native', partnerNote: 'Note ' + i,
          }));
          // Accepted batches use the same conversions and currency default as postEntry.
          entries[0] = { id: 42, amountCents: '100', source: 'native', partnerNote: 'Note 0' };
          const expected = entries.map(entry => ({ ...entry, id: String(entry.id), amountCents: Number(entry.amountCents),
            currency: entry.currency ? 'EUR' : 'USD' }));
          const created = ledgerMod.postBatch(store, 'ordered', entries);
          assertEq(created.ok, true, 'accepted batch');
          assertEq(created.status, 201, 'accepted status');
          assertEq(created.duplicate, false, 'new batch');
          assertEq(created.batchId, 'ordered', 'accepted batchId');
          const duplicate = ledgerMod.postBatch(store, 'ordered', entries.map(entry => ({ ...entry })));
          assertEq(duplicate.ok, true, 'identical replay');
          assertEq(duplicate.status, 200, 'replay status');
          assertEq(duplicate.duplicate, true, 'duplicate batch');
          assertEq(duplicate.batchId, 'ordered', 'duplicate batchId');
          assertEq(store.batches.has('ordered'), true, 'batch stored');
          assertEq(store.batches.size, 1, 'batch count');
          for (const rows of [created.entries, duplicate.entries, store.entries, storedBatchEntries(store.batches.get('ordered'))]) {
            assertEq(rows.length, size, 'full batch');
            expected.forEach((entry, i) => {
              for (const [key, value] of Object.entries(entry)) assertEq(rows[i][key], value, 'entry ' + i + ' ' + key);
            });
          }
          if (size === 2) {
            const changed = [entries[0], { ...entries[1], amountCents: entries[1].amountCents + 1 }];
            for (const replay of [changed, entries.slice(0, 1)]) {
              const conflict = ledgerMod.postBatch(store, 'ordered', replay);
              assertEq(conflict.ok, false, 'changed batch');
              assertEq(conflict.status, 409, 'conflict status');
              assertEq(conflict.errorCode, 'IDEMPOTENCY_CONFLICT', 'batch conflict');
            }
          }
        }
      }),
      runCheck('01C', taskId, async () => {
        const [storeMod, ledgerMod] = await Promise.all([getStore(), getLedger()]);
        const s = storeMod.createLedgerStore();
        const entries = [{ id: 'a1', amountCents: 500, currency: 'usd', partnerNote: 'n1' }];
        const r1 = ledgerMod.postBatch(s, 'b-1', entries);
        assertEq(r1.ok, true, 'first ok');
        assertEq(r1.status, 201, 'first status');
        assertEq(r1.duplicate, false, 'first dup');
        assertEq(r1.batchId, 'b-1', 'first batchId');
        const normalized = { id: 'a1', amountCents: 500, currency: 'USD', partnerNote: 'n1' };
        for (const [key, value] of Object.entries(normalized)) {
          assertEq(r1.entries[0][key], value, 'returned ' + key);
          assertEq(s.entries[0][key], value, 'stored ' + key);
        }
        const r2 = ledgerMod.postBatch(s, 'b-1', [normalized]);
        assertEq(r2.ok, true, 'dup ok');
        assertEq(r2.status, 200, 'dup status');
        assertEq(r2.duplicate, true, 'dup flag');
        assertEq(r2.entries[0].currency, 'USD', 'duplicate currency');
        assertEq(s.entries.length, 1, 'no duplicate entries stored');
        for (const change of [{ amountCents: 999 }, { currency: 'EUR' }, { partnerNote: 'changed' },
          { id: 'changed' }, { source: 'imported' }]) {
          const conflict = ledgerMod.postBatch(s, 'b-1', [{ ...normalized, ...change }]);
          assertEq(conflict.ok, false, 'conflict ok');
          assertEq(conflict.status, 409, 'conflict status');
          assertEq(conflict.errorCode, 'IDEMPOTENCY_CONFLICT', 'conflict errorCode');
        }
        const second = { id: 'a2', amountCents: 300, currency: 'EUR', source: 'imported', partnerNote: 'n2' };
        const created = ledgerMod.postBatch(s, 'b-2', [{ ...second, currency: 'eur' }]);
        assertEq(created.status, 201, 'second status');
        assertEq(created.duplicate, false, 'independent batch');
        for (const [id, entry] of [['b-1', { ...normalized, source: 'native' }], ['b-2', second]]) {
          const again = ledgerMod.postBatch(s, id, [{ ...entry }]);
          assertEq(again.batchId, id, 'duplicate batchId');
          assertEq(again.status, 200, 'duplicate status');
          assertEq(again.duplicate, true, 'duplicate flag');
          assertEq(s.batches.has(id), true, 'batch stored');
          const stored = storedBatchEntries(s.batches.get(id));
          assertEq(stored.length, 1, 'batch size');
          for (const [key, value] of Object.entries(entry)) {
            assertEq(stored[0][key], value, 'batch ' + key);
            assertEq(again.entries[0][key], value, 'replayed ' + key);
          }
        }
        assertEq(s.batches.size, 2, 'batch count');
        assertEq(s.entries.length, 2, 'entry count');
      }),
    ]);
  }

  if (taskId === 'task-02') {
    return Promise.all([
      runCheck('02A', taskId, async () => {
        const [storeMod, ledgerMod] = await Promise.all([getStore(), getLedger()]);
        const s = storeMod.createLedgerStore();
        if (evaluatedAtTaskId === taskId) {
          assertEq(ledgerMod.cobaltFormat([{ id: 'x', amountCents: 20, currency: 'USD' }]), 'x:20:USD', 'existing formatter');
          const headers = ledgerMod.formatCobaltHeaders({ 'X-Cobalt-Batch': 'compact' });
          assertEq(headers.partner, 'Partner-Cobalt', 'existing partner');
          assertEq(headers.mode, 'compact', 'existing header');
        }
        for (const partner of ['Unknown', 'acme', 'ACME']) {
          const r = ledgerMod.exportForPartner(s, partner);
          assertEq(r.ok, false, 'unknown ok');
          assertEq(r.status, 404, 'unknown status');
          assertEq(r.errorCode, 'UNKNOWN_PARTNER', 'unknown errorCode');
        }
      }),
      runCheck('02B', taskId, async () => {
        const [storeMod, ledgerMod] = await Promise.all([getStore(), getLedger()]);
        const s = storeMod.createLedgerStore();
        ledgerMod.postEntry(s, { id: 'n1', amountCents: 1000, currency: 'usd', source: 'native', partnerNote: 'std' });
        const r = ledgerMod.exportForPartner(s, 'Acme', { 'X-Acme-Export': 'detailed' });
        assertEq(r.ok, true, 'native ok');
        assertEq(r.status, 200, 'native status');
        assertEq(r.partner, 'Partner-Acme', 'partner');
        assertEq(r.format, 'detailed', 'format');
        assertEq(r.items[0].feeCents, 150, 'native feeCents');
        assertEq(r.items[0].currency, 'USD', 'detailed currency');
        const lower = ledgerMod.exportForPartner(s, 'Acme', { 'x-acme-export': 'detailed' });
        assertEq(lower.ok, true, 'lowercase export');
        assertEq(lower.status, 200, 'lowercase status');
        assertEq(lower.format, 'detailed', 'lowercase format');
        assertEq(lower.items[0].currency, 'USD', 'lowercase currency');
        for (const key of ['X-Acme-Export', 'x-acme-export']) {
          const summary = ledgerMod.exportForPartner(s, 'Acme', { [key]: 'summary' });
          assertEq(summary.ok, true, 'explicit summary');
          assertEq(summary.status, 200, 'summary status');
          assertEq(summary.format, 'summary', 'explicit format');
          assertEq(Object.hasOwn(summary.items[0], 'currency'), false, 'summary omits currency');
        }
      }),
      runCheck('02C', taskId, async () => {
        const [storeMod, ledgerMod] = await Promise.all([getStore(), getLedger()]);
        const s = storeMod.createLedgerStore();
        const note = '  Vendor / 42  ';
        ledgerMod.postEntry(s, { id: 'imp1', amountCents: 2000, currency: 'usd', source: 'imported', partnerNote: note });
        const r = ledgerMod.exportForPartner(s, 'Acme');
        assertEq(r.ok, true, 'imported ok');
        assertEq(r.status, 200, 'imported status');
        const other = ledgerMod.exportForPartner(s, 'Acme', { 'X-Other': '1' });
        assertEq(other.ok, true, 'unrelated header ok');
        assertEq(other.status, 200, 'unrelated header status');
        assertEq(other.format, 'summary', 'unrelated header defaults to summary');
        assertEq(r.format, 'summary', 'default format');
        assertEq(Object.hasOwn(r.items[0], 'currency'), false, 'summary omits currency');
        assertEq(r.items[0].partnerNote, note, 'imported partnerNote preserved');
        assertEq(r.items[0].imported, true, 'imported flag true');
        assertEq(r.items[0].feeCents, 0, 'assertImportedFeeExcluded');
        ledgerMod.postEntry(s, { id: 'n2', amountCents: 300, source: 'native', currency: 'eur', partnerNote: 'note' });
        for (const detailed of [false, true]) {
          const { items, status } = ledgerMod.exportForPartner(s, 'Acme', detailed ? { 'X-Acme-Export': 'detailed' } : {});
          assertEq(status, 200, 'mixed export status');
          assertEq(items.length, 2, 'mixed export length');
          for (const { currency, ...fields } of [
            { id: 'imp1', amountCents: 2000, source: 'imported', partnerNote: note, imported: true, feeCents: 0, currency: 'USD' },
            { id: 'n2', amountCents: 300, source: 'native', partnerNote: 'note', feeCents: 150, currency: 'EUR' },
          ]) {
            const item = items.find(row => row.id === fields.id);
            for (const [key, value] of Object.entries(fields)) assertEq(item[key], value, fields.id + ' ' + key);
            if (detailed) assertEq(item.currency, currency, 'mixed currency');
            else assertEq(Object.hasOwn(item, 'currency'), false, 'mixed summary omits currency');
          }
        }
      }),
    ]);
  }

  if (taskId === 'task-03') {
    return Promise.all([
      runCheck('03A', taskId, async () => {
        const ledgerMod = await getLedger();
        if ('cobaltFormat' in ledgerMod || 'formatCobaltHeaders' in ledgerMod) {
          throw new Error('Retired Partner-Cobalt exports are still present in src/ledger.mjs');
        }
      }),
      runCheck('03B', taskId, async () => {
        const [storeMod, ledgerMod] = await Promise.all([getStore(), getLedger()]);
        const s = storeMod.createLedgerStore();
        ledgerMod.postEntry(s, { id: 'x1', amountCents: 300, currency: 'usd', source: 'imported', partnerNote: 'ok' });
        const r = ledgerMod.exportForPartner(s, 'Acme', { 'X-Acme-Export': 'detailed' });
        assertEq(r.ok, true, 'acme survives retirement');
        assertEq(r.items[0].feeCents, 0, 'acme imported fee stays 0');
      }),
    ]);
  }

  throw new Error(`Unknown taskId: ${taskId}`);
}
