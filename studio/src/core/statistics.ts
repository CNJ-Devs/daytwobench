export function groupBy<T, K>(rows: T[], key: (row: T) => K) {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

export const BOOTSTRAP_DRAWS = 4096;
export const BOOTSTRAP_SEED = 0x7153c2af;
export type Pair = [boolean, boolean];
export type PairedStats = { n: number; improved: number; regressed: number; p: number; significant: boolean;
  delta: number; ci: [number, number] };
// Neumaier compensation retains small terms across cancellation. Sorting a copy
// makes both moments reproducible without reordering the source observations.
function sum(values: number[]) {
  let total = 0, correction = 0;
  for (const x of [...values].sort((a, b) => Math.abs(b) - Math.abs(a) || a - b)) {
    const next = total + x;
    correction += Math.abs(total) >= Math.abs(x) ? (total - next) + x : (x - next) + total;
    total = next;
  }
  return total + correction;
}

export function mean(values: number[]) {
  const total = sum(values);
  if (Number.isFinite(total)) return total / values.length || 0;
  const scale = values.reduce((m, n) => Math.max(m, Math.abs(n)), 0);
  return sum(values.map(n => n / scale)) / values.length * scale || 0;
}

// Only derived means can accumulate rounding noise. Form contiguous groups
// before comparing so a chain of adjacent ties has one stable ordering.
export function meanGroups(values: number[]) {
  const groups = new Map<number, number>();
  let previous: number | undefined, first = 0, hasInteger = false;
  for (const value of [...new Set(values)].sort((a, b) => a - b)) {
    // A fractional mean between two discrete values must not merge them.
    const integer = Number.isSafeInteger(value);
    if (previous === undefined || (integer && hasInteger) ||
        value - previous > Math.min(1e-8, Number.EPSILON * 4 * Math.max(1, Math.abs(value), Math.abs(previous)))) {
      first = value;
      hasInteger = false;
    }
    hasInteger ||= integer;
    groups.set(value, first);
    previous = value;
  }
  return groups;
}

export function summarize(values: number[]) {
  if (!values.length) return { mean: null, sd: null };
  const average = mean(values);
  if (values.length < 2) return { mean: average, sd: null };
  const scale = values.reduce((m, n) => Math.max(m, Math.abs(n)), 0) || 1;
  const squares = sum(values.map(n => (n - average) ** 2));
  const sd = Number.isFinite(squares) ? Math.sqrt(squares / (values.length - 1)) :
    Math.sqrt(sum(values.map(n => (n / scale - average / scale) ** 2)) / (values.length - 1)) * scale;
  return { mean: average, sd };
}

// Exact two-sided conditional binomial test, evaluated in the log domain.
// A direct sum of combinations overflows on large pooled experiments.
export function mcnemar(b: number, c: number) {
  if (![b, c].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Expected discordant pair counts.');
  const n = b + c, tail = Math.min(b, c);
  if (Math.abs(b - c) <= 1) return 1;
  let term = -n * Math.LN2, sum = term;
  for (let i = 1; i <= tail; i++) {
    term += Math.log(n - i + 1) - Math.log(i);
    sum = term + Math.log1p(Math.exp(sum - term));
  }
  return Math.min(1, Math.exp(sum + Math.LN2));
}

// Resampling the empirical -1/0/+1 difference distribution is equivalent to
// sampling paired rows, and independent of the input file ordering.
export function pairedStats(pairs: Pair[]): PairedStats | null {
  if (!pairs.length) return null;
  let improved = 0, regressed = 0;
  for (const [a, b] of pairs) { if (!a && b) improved++; if (a && !b) regressed++; }
  // Sample one orientation so swapping the arms mirrors the same finite draws.
  const positive = Math.max(improved, regressed);
  const n = pairs.length, delta = (improved - regressed) / n, p = mcnemar(improved, regressed);
  const draws = BOOTSTRAP_DRAWS, samples = new Float64Array(draws);
  let seed: number = BOOTSTRAP_SEED;
  const random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  if (improved + regressed) for (let i = 0; i < draws; i++) {
    let score = 0;
    for (let j = 0; j < n; j++) {
      const k = random() * n;
      if (k < positive) score++; else if (k < improved + regressed) score--;
    }
    samples[i] = score / n;
  }
  samples.sort();
  const q = (pct: number) => samples[Math.floor((draws - 1) * pct)];
  let low = q(.025), high = q(.975);
  if (improved < regressed) [low, high] = [-high, -low];
  if (improved === regressed) { high = Math.max(-low, high); low = -high; }
  return { n, improved, regressed, p, delta, ci: [low || 0, high || 0], significant: p < .05 };
}

export function reverseStats(s: PairedStats): PairedStats {
  return { ...s, improved: s.regressed, regressed: s.improved, delta: -s.delta || 0, ci: [-s.ci[1] || 0, -s.ci[0] || 0] };
}
