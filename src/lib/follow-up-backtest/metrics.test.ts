/**
 * Intervals, tests and scores, against values worked by hand.
 *
 *   npx tsx --test src/lib/follow-up-backtest/metrics.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { averagePrecision, brier, calibration, mcnemarExact, wilson } from "./metrics";

const close = (actual: number, expected: number, within = 1e-4) =>
  assert.ok(Math.abs(actual - expected) < within, `${actual} is not ${expected}`);

describe("Wilson intervals", () => {
  it("gives 5 of 10 an interval from about 24% to 76%", () => {
    const p = wilson(5, 10);
    close(p.low, 0.2366);
    close(p.high, 0.7634);
  });

  it("does not let nought of ten mean nought: the top of the interval is near 28%", () => {
    const p = wilson(0, 10);
    assert.equal(p.estimate, 0);
    assert.equal(p.low, 0);
    close(p.high, 0.2775);
  });

  it("says nothing is known of nought of nought", () => {
    assert.deepEqual(wilson(0, 0), { count: 0, of: 0, estimate: null, low: 0, high: 1 });
  });
});

describe("McNemar's exact test", () => {
  it("gives five disagreements all one way a p of 1/16", () => {
    close(mcnemarExact(5, 0), 0.0625);
    close(mcnemarExact(0, 5), 0.0625);
  });

  it("finds nothing in an even split or in no disagreement", () => {
    assert.equal(mcnemarExact(5, 5), 1);
    assert.equal(mcnemarExact(0, 0), 1);
  });

  it("stays a probability for a large count", () => {
    const p = mcnemarExact(300, 200);
    assert.ok(p > 0 && p < 0.001);
  });
});

describe("scores", () => {
  it("gives a list that ranks every lapse first an average precision of one", () => {
    const rows = [
      { score: 0.9, positive: true },
      { score: 0.8, positive: true },
      { score: 0.1, positive: false },
    ];
    assert.equal(averagePrecision(rows), 1);
  });

  it("gives a list that ranks the lapse last its share of the list", () => {
    const rows = [
      { score: 0.9, positive: false },
      { score: 0.8, positive: false },
      { score: 0.1, positive: true },
    ];
    close(averagePrecision(rows)!, 1 / 3);
  });

  it("has no average precision without a lapse", () => {
    assert.equal(averagePrecision([{ score: 0.5, positive: false }]), null);
  });

  it("scores a sure and right forecast nought and a sure and wrong one, one", () => {
    assert.equal(brier([{ score: 1, positive: true }]), 0);
    assert.equal(brier([{ score: 1, positive: false }]), 1);
  });

  it("puts each score in its bin beside what happened there", () => {
    const bins = calibration(
      [
        { score: 0.05, positive: false },
        { score: 0.15, positive: true },
        { score: 0.95, positive: true },
        { score: 1, positive: true },
      ],
      5,
    );
    assert.deepEqual(
      bins.map((bin) => [bin.from, bin.rows, bin.observed]),
      [
        [0, 2, 0.5],
        [0.8, 2, 1],
      ],
    );
  });
});
