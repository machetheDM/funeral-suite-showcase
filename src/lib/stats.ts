/**
 * Two small pieces of statistics, shared by the follow-up backtest
 * (src/lib/follow-up-backtest/) and the readings evaluation
 * (src/lib/assistant/reading-eval.ts). Both measure on samples of tens to
 * hundreds, where a bare percentage misleads: "0 misreads" on 15 fields and
 * on 1,500 fields are different claims, and an interval says how different.
 */

export type Proportion = { count: number; of: number; estimate: number | null; low: number; high: number };

/** Wilson score interval; 1.96 is 95%. 0 of 0 is the whole range: nothing is known. */
export function wilson(count: number, of: number, z = 1.96): Proportion {
  if (of === 0) return { count, of, estimate: null, low: 0, high: 1 };
  const p = count / of;
  const z2 = z * z;
  const centre = (p + z2 / (2 * of)) / (1 + z2 / of);
  const half = (z * Math.sqrt((p * (1 - p)) / of + z2 / (4 * of * of))) / (1 + z2 / of);
  return { count, of, estimate: p, low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

/** log of n choose k, by sums of logs: exact enough for n in the thousands. */
function logChoose(n: number, k: number): number {
  let sum = 0;
  for (let i = 1; i <= k; i++) sum += Math.log(n - k + i) - Math.log(i);
  return sum;
}

/**
 * McNemar's exact test, two-sided. `onlyA` is how many cases the first list
 * got right and the second wrong; `onlyB` the reverse. Under "neither is
 * better" each disagreement is a fair coin, so the p-value is the binomial
 * tail at least as far out as what was seen, doubled and capped at 1.
 */
export function mcnemarExact(onlyA: number, onlyB: number): number {
  const n = onlyA + onlyB;
  if (n === 0) return 1;
  const k = Math.min(onlyA, onlyB);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += Math.exp(logChoose(n, i) - n * Math.LN2);
  return Math.min(1, 2 * tail);
}

