/**
 * The readings report: runs of one model pooled, intervals beside the
 * counts, and nothing from a dry run.
 *
 *   npx tsx --test src/lib/assistant/readings-report.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fieldsNeededFor, misreadRate } from "./reading-eval";
import { readingsReport, readingsReportTable, type ReadingsResultsFile } from "./readings-report";
import { wilson } from "../stats";

const tally = (right: number, wrong = 0, blank = 0, invented = 0) => ({ right, blank, wrong, invented, none: 0 });

function run(model: string, wrong: number, extra: Partial<ReadingsResultsFile> = {}): ReadingsResultsFile {
  return {
    provider: "gemini",
    model,
    at: "2026-11-11T00:00:00.000Z",
    run: true,
    messages: { cases: 10, outcomeRight: 10, tallies: { phone: tally(10 - wrong, wrong) } },
    notices: { cases: 5, outcomeRight: 5, tallies: { idNumber: tally(5) } },
    tributes: { cases: 6, shown: 6, expectedMet: 6, forbiddenShown: [] },
    spent: { input: 100, output: 10 },
    ...extra,
  };
}

describe("the misread rate", () => {
  it("is counted over the fields offered, not the cases, and carries its interval", () => {
    const rate = misreadRate({ a: tally(13, 1, 4), b: tally(0, 0, 0, 1) });
    assert.equal(rate.count, 2);
    assert.equal(rate.of, 15); // 13 right + 1 wrong + 1 invented; blanks were not offered
    assert.deepEqual(rate, wilson(2, 15));
  });

  it("says how many clean fields a ceiling takes", () => {
    assert.equal(fieldsNeededFor(0.05), 73);
    assert.equal(fieldsNeededFor(0.01), 381);
    assert.ok(wilson(0, fieldsNeededFor(0.01)).high <= 0.01);
    assert.ok(wilson(0, fieldsNeededFor(0.01) - 1).high > 0.01);
    assert.throws(() => fieldsNeededFor(0));
  });
});

describe("the report", () => {
  it("pools runs of the same model, and keeps each run's misreads beside the pool", () => {
    const rows = readingsReport([run("flash", 1), run("flash", 0), run("gemma", 0)]);
    const flash = rows.find((row) => row.model === "flash")!;
    assert.equal(flash.runs, 2);
    assert.deepEqual(flash.misreadByRun, [1, 0]);
    assert.equal(flash.misread.count, 1);
    assert.equal(flash.misread.of, 30);
    assert.deepEqual(flash.tributesShown, { count: 12, of: 12 });
    assert.deepEqual(flash.tokens, { input: 200, output: 20 });
  });

  it("puts the model with the lowest ceiling on misreads first", () => {
    const rows = readingsReport([run("risky", 3), run("careful", 0)]);
    assert.deepEqual(
      rows.map((row) => row.model),
      ["careful", "risky"],
    );
  });

  it("leaves out a dry run, which holds estimates and no readings", () => {
    assert.deepEqual(readingsReport([run("flash", 0, { run: false })]), []);
    assert.match(readingsReportTable([]), /No results from a real run yet/);
  });

  it("counts a failed request apart from a misread", () => {
    const failing = run("flash", 0, {
      notices: { cases: 5, outcomeRight: 4, tallies: { idNumber: tally(4, 0, 1) }, results: [{ stop: "error" }, { stop: "end_turn" }] },
    });
    const [row] = readingsReport([failing]);
    assert.equal(row.failed, 1);
    assert.equal(row.misread.count, 0);
  });

  it("reads a section --only left out as absent, not as nought of nought", () => {
    const [row] = readingsReport([run("flash", 0, { notices: undefined, tributes: undefined })]);
    assert.equal(row.misread.of, 10);
    assert.deepEqual(row.tributesShown, { count: 0, of: 0 });
  });

  it("reads the results files already in the repository", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const folder = join(import.meta.dirname, "..", "..", "..", "evals", "readings", "results");
    const files = readdirSync(folder)
      .filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as ReadingsResultsFile);
    const rows = readingsReport(files);
    assert.ok(rows.length >= 2);
    for (const row of rows) assert.ok(row.misread.of > 0 && row.misread.high < 1);
  });
});
