/**
 * The readings evaluation's results files, side by side
 * (npm run eval:readings -- --report).
 *
 * One run of 21 made-up cases is a small sample, so the report does two
 * things a single run's printout does not. Runs of the same model are
 * pooled, which is how a second or third run narrows the interval rather
 * than replacing the first. And the misread rate is shown with the top of
 * its 95% interval beside it, so "0 misread" on fifteen fields is read as
 * "no worse than about one in five", which is all it can say.
 */
import type { Proportion } from "../stats";
import { emptyTally, misreadRate, type FieldVerdict, type Tally } from "./reading-eval";

type ReadingPart = { cases: number; outcomeRight: number; tallies: Record<string, Tally>; results?: Array<{ stop: string | null }> };
type TributePart = { cases: number; shown: number; expectedMet: number; forbiddenShown: string[]; results?: Array<{ stop: string | null }> };

/** A results file as scripts/eval-readings.ts writes it; a section is absent when --only left it out. */
export type ReadingsResultsFile = {
  provider: string;
  model: string;
  at: string;
  run: boolean;
  messages?: ReadingPart;
  notices?: ReadingPart;
  tributes?: TributePart;
  spent?: { input: number; output: number };
};

export type ReadingsReportRow = {
  provider: string;
  model: string;
  runs: number;
  /** Messages and notices together: what a person would be offered to check. */
  misread: Proportion;
  /** Per run, so a reader can see whether runs agree. */
  misreadByRun: number[];
  blank: number;
  sortedRightly: { count: number; of: number };
  /** Requests that failed outright: not readings, and not counted as misreads. */
  failed: number;
  tributesShown: { count: number; of: number };
  forbiddenShown: number;
  tokens: { input: number; output: number };
};

const VERDICTS: FieldVerdict[] = ["right", "blank", "wrong", "invented", "none"];

function addTallies(into: Record<string, Tally>, from: Record<string, Tally>, prefix: string): void {
  for (const [field, tally] of Object.entries(from)) {
    const key = `${prefix}.${field}`;
    const sum = (into[key] ??= emptyTally());
    for (const verdict of VERDICTS) sum[verdict] += tally[verdict];
  }
}

/** Only real runs are reported: a dry run's file holds estimates, not readings. */
export function readingsReport(files: readonly ReadingsResultsFile[]): ReadingsReportRow[] {
  const groups = new Map<string, ReadingsResultsFile[]>();
  for (const file of files) {
    if (!file.run) continue;
    const key = `${file.provider}\u0000${file.model}`;
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }

  const rows: ReadingsReportRow[] = [];
  for (const runs of groups.values()) {
    const pooled: Record<string, Tally> = {};
    const misreadByRun: number[] = [];
    let sorted = 0;
    let sortedOf = 0;
    let failed = 0;
    let shown = 0;
    let shownOf = 0;
    let forbidden = 0;
    const tokens = { input: 0, output: 0 };
    for (const run of runs) {
      const own: Record<string, Tally> = {};
      for (const name of ["messages", "notices"] as const) {
        const part = run[name];
        if (!part) continue;
        addTallies(own, part.tallies, name);
        addTallies(pooled, part.tallies, name);
        sorted += part.outcomeRight;
        sortedOf += part.cases;
        failed += (part.results ?? []).filter((item) => item.stop === "error").length;
      }
      misreadByRun.push(misreadRate(own).count);
      if (run.tributes) {
        shown += run.tributes.shown;
        shownOf += run.tributes.cases;
        forbidden += run.tributes.forbiddenShown.length;
        failed += (run.tributes.results ?? []).filter((item) => item.stop === "error").length;
      }
      tokens.input += run.spent?.input ?? 0;
      tokens.output += run.spent?.output ?? 0;
    }
    rows.push({
      provider: runs[0].provider,
      model: runs[0].model,
      runs: runs.length,
      misread: misreadRate(pooled),
      misreadByRun,
      blank: Object.values(pooled).reduce((sum, tally) => sum + tally.blank, 0),
      sortedRightly: { count: sorted, of: sortedOf },
      failed,
      tributesShown: { count: shown, of: shownOf },
      forbiddenShown: forbidden,
      tokens,
    });
  }
  // Safest first: the fewest misreads for what was offered, by the top of the interval.
  return rows.sort((a, b) => a.misread.high - b.misread.high || a.model.localeCompare(b.model));
}

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;

export function readingsReportTable(rows: readonly ReadingsReportRow[]): string {
  if (rows.length === 0) return "No results from a real run yet. Run: npm run eval:readings -- --run";
  const header = ["model", "runs", "misread of offered (95% CI)", "blank", "sorted rightly", "tributes shown", "forbidden shown", "failed"];
  const body = rows.map((row) => [
    `${row.provider}/${row.model}`,
    String(row.runs),
    `${row.misread.count} of ${row.misread.of} (${pct(row.misread.low)} to ${pct(row.misread.high)})` +
      (row.runs > 1 ? ` [per run: ${row.misreadByRun.join(", ")}]` : ""),
    String(row.blank),
    `${row.sortedRightly.count} of ${row.sortedRightly.of}`,
    `${row.tributesShown.count} of ${row.tributesShown.of}`,
    String(row.forbiddenShown),
    String(row.failed),
  ]);
  const widths = header.map((title, column) => Math.max(title.length, ...body.map((line) => line[column].length)));
  const line = (cells: string[]) => cells.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd();
  return [line(header), line(widths.map((width) => "-".repeat(width))), ...body.map(line)].join("\n");
}
