/**
 * The arithmetic of "is it better, and could that be luck?".
 *
 * A parlour's book is a few hundred members and a lapse a month is a lot.
 * At that size a point estimate on its own misleads: 3 of 4 is "75%" and
 * says almost nothing. So every proportion here comes with a Wilson
 * interval (which, unlike the textbook ±1.96·√(p(1−p)/n), stays inside 0 to
 * 1 and does not collapse to nothing at 0 of n), and the comparison of two
 * lists on the same members is McNemar's exact test, which uses only the
 * members the two lists disagree on. Both live in src/lib/stats.ts, which
 * the readings evaluation uses too.
 */

export { mcnemarExact, wilson, type Proportion } from "../stats";

/**
 * Average precision: the area under the precision–recall curve as the
 * ranked list is walked down. On a rare outcome it is the honest summary;
 * ROC AUC flatters a model on the many easy negatives. A list with no
 * skill scores the base rate, so it is read against that.
 */
export function averagePrecision(scored: ReadonlyArray<{ score: number; positive: boolean }>): number | null {
  const positives = scored.filter((row) => row.positive).length;
  if (positives === 0) return null;
  const ranked = [...scored].sort((a, b) => b.score - a.score);
  let hits = 0;
  let sum = 0;
  ranked.forEach((row, index) => {
    if (!row.positive) return;
    hits += 1;
    sum += hits / (index + 1);
  });
  return sum / positives;
}

/** Mean squared error of a probability against what happened. Lower is better. */
export function brier(scored: ReadonlyArray<{ score: number; positive: boolean }>): number | null {
  if (scored.length === 0) return null;
  return scored.reduce((sum, row) => sum + (row.score - (row.positive ? 1 : 0)) ** 2, 0) / scored.length;
}

export type CalibrationBin = { from: number; to: number; rows: number; meanScore: number; observed: number };

/**
 * Does "0.3" mean three in ten? Rows in equal-width bins of score, each
 * bin's mean score beside the share that lapsed. A model can rank well and
 * still say 0.3 where one in ten lapses; anyone shown the number would be
 * misled, which is one reason the product shows none.
 */
export function calibration(scored: ReadonlyArray<{ score: number; positive: boolean }>, bins = 5): CalibrationBin[] {
  const out: CalibrationBin[] = [];
  for (let b = 0; b < bins; b++) {
    const from = b / bins;
    const to = (b + 1) / bins;
    const inBin = scored.filter((row) => row.score >= from && (b === bins - 1 ? row.score <= to : row.score < to));
    if (inBin.length === 0) continue;
    out.push({
      from,
      to,
      rows: inBin.length,
      meanScore: inBin.reduce((sum, row) => sum + row.score, 0) / inBin.length,
      observed: inBin.filter((row) => row.positive).length / inBin.length,
    });
  }
  return out;
}
