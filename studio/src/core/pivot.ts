import { trackLabel } from './track-identity.js';
import { groupBy } from './statistics.js';
import { lowestTrust, type Trust } from './provenance-model.js';
import type { ResultRow, Standing } from './aggregate-model.js';

export const pivotAxes = ['trackId', 'model', 'profile', 'harness'] as const;
export type PivotAxis = typeof pivotAxes[number];
type PivotCell = {
  passed: number; total: number; rate: number; runs: number; trust: Trust; uncachedTokens: number | null;
};
export interface PivotTable {
  axis: PivotAxis; columns: string[];
  rows: { armId: string; displayName: string; trust: Trust; cells: (PivotCell | null)[] }[];
}

// Pool the observed task counts, including early exits. No observations is
// distinct from a measured zero. The same table powers Studio and exports.
export const observedPass = (r: ResultRow): r is ResultRow & { passed: number } => r.passed !== null;
export function observedTotal(rows: ResultRow[], field: 'tokens' | 'uncachedTokens' | 'wallClockMs') {
  const values = rows.flatMap(r => r[field] ?? []);
  return values.length ? values.reduce((sum, n) => sum + n, 0) : null;
}

export function pooled(rows: ResultRow[]): PivotCell | null {
  const observed = rows.filter(observedPass);
  if (!observed.length) return null;
  const passed = observed.reduce((sum, r) => sum + r.passed, 0);
  const total = observed.reduce((sum, r) => sum + r.total, 0);
  return { passed, total, rate: passed / total, runs: observed.length, uncachedTokens: observedTotal(rows, 'uncachedTokens'),
    trust: lowestTrust(rows.map(row => row.trust)) };
}

type Track = Pick<ResultRow, 'trackId' | 'trackVersion' | 'trackDigest'>;
export function trackColumnLabels(rows: Track[]) {
  const lengths = new Map<string, number>();
  for (const [label, group] of groupBy(rows, row => trackLabel(row))) {
    const digests = [...new Set(group.map(r => r.trackDigest))];
    if (digests.length < 2) continue;
    let length = 8;
    while (new Set(digests.map(d => d.slice(0, length))).size < digests.length) length++;
    lengths.set(label, length);
  }
  return (row: Track) => {
    const label = trackLabel(row), length = lengths.get(label);
    return length ? label + ' · ' + row.trackDigest.slice(0, length) : label;
  };
}

export function pivotLabel(rows: ResultRow[], axis: PivotAxis) {
  return axis === 'trackId' ? trackColumnLabels(rows) : (row: ResultRow) => row[axis];
}

export function pivotTable(rows: ResultRow[], standings: Standing[], axis: PivotAxis): PivotTable {
  const label = pivotLabel(rows, axis);
  const key = axis === 'trackId' ? (row: ResultRow) => JSON.stringify([row.trackId, row.trackVersion, row.trackDigest]) : label;
  const labels = new Map(rows.map(row => [key(row), label(row)]));
  const keys = [...labels.keys()].sort();
  const columns = keys.map(id => labels.get(id)!);
  const arms = groupBy(rows, row => row.armId);
  return { axis, columns, rows: standings.map(({ armId, displayName, trust }) => {
    const groups = groupBy(arms.get(armId) ?? [], key);
    const cells = keys.map(column => {
      const group = groups.get(column);
      return group ? pooled(group) : null;
    });
    return { armId, displayName, trust, cells };
  }) };
}
export function buildPivots(rows: ResultRow[], standings: Standing[]) {
  return Object.fromEntries(pivotAxes.map(axis => [axis, pivotTable(rows, standings, axis)])) as Record<PivotAxis, PivotTable>;
}
