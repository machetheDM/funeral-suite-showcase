/**
 * Logistic regression, written out: the first candidate the follow-up rule
 * is measured against.
 *
 * Why this and not a library or a boosted tree. It is the smallest model
 * that can beat a rule, its weights read as "this feature pushes towards a
 * lapse", which a parlour owner can be told, and it needs no dependency in
 * a product that carries none for numbers. If it cannot beat the rule on a
 * parlour's months, something bigger has to say why it would before it is
 * tried. Any other model plugs into backtest.ts as a Candidate.
 *
 * Deterministic on purpose: full-batch gradient descent from zero weights,
 * no shuffling, no random start. The same rows give the same weights, so a
 * backtest's numbers can be checked by running it again.
 *
 * Features are standardised with the training rows' own means and spreads.
 * Taking them from all rows would leak the test months into the scaling.
 */

export type LogisticOptions = {
  /** L2 penalty on the weights, not the intercept. */
  l2?: number;
  learningRate?: number;
  iterations?: number;
};

export type LogisticModel = {
  intercept: number;
  /** Per standardised feature. */
  weights: number[];
  means: number[];
  spreads: number[];
  predict(x: readonly number[]): number;
};

export function sigmoid(z: number): number {
  // Split so a large |z| never overflows Math.exp.
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

export function fitLogistic(
  xs: readonly (readonly number[])[],
  ys: readonly number[],
  options: LogisticOptions = {},
): LogisticModel {
  const { l2 = 0.01, learningRate = 0.5, iterations = 600 } = options;
  if (xs.length === 0 || xs.length !== ys.length) throw new Error("fitLogistic needs as many labels as rows, and at least one.");
  const width = xs[0].length;
  const n = xs.length;

  const means = new Array<number>(width).fill(0);
  const spreads = new Array<number>(width).fill(0);
  for (const x of xs) for (let j = 0; j < width; j++) means[j] += x[j] / n;
  for (const x of xs) for (let j = 0; j < width; j++) spreads[j] += (x[j] - means[j]) ** 2 / n;
  // A feature that never varies in training carries nothing; dividing by
  // one leaves it at nought rather than dividing by nought. "Never varies"
  // allows for rounding: the mean of five hundred sevens is not exactly
  // seven, and dividing that dust by its own tiny spread turns it into ±1.
  for (let j = 0; j < width; j++) {
    const spread = Math.sqrt(spreads[j]);
    if (spread > 1e-9 * Math.max(1, Math.abs(means[j]))) {
      spreads[j] = spread;
    } else {
      // Centre on the value itself, so the feature is exactly nought.
      means[j] = xs[0][j];
      spreads[j] = 1;
    }
  }

  const zs = xs.map((x) => x.map((value, j) => (value - means[j]) / spreads[j]));
  let intercept = 0;
  const weights = new Array<number>(width).fill(0);

  for (let step = 0; step < iterations; step++) {
    let gIntercept = 0;
    const g = new Array<number>(width).fill(0);
    for (let i = 0; i < n; i++) {
      let z = intercept;
      for (let j = 0; j < width; j++) z += weights[j] * zs[i][j];
      const error = sigmoid(z) - ys[i];
      gIntercept += error / n;
      for (let j = 0; j < width; j++) g[j] += (error * zs[i][j]) / n;
    }
    intercept -= learningRate * gIntercept;
    for (let j = 0; j < width; j++) weights[j] -= learningRate * (g[j] + l2 * weights[j]);
  }

  return {
    intercept,
    weights,
    means,
    spreads,
    predict(x) {
      let z = intercept;
      for (let j = 0; j < width; j++) z += weights[j] * ((x[j] - means[j]) / spreads[j]);
      return sigmoid(z);
    },
  };
}

/** Mean log loss with the L2 term: what fitLogistic walks down. Used by the gradient test. */
export function penalisedLogLoss(
  intercept: number,
  weights: readonly number[],
  zs: readonly (readonly number[])[],
  ys: readonly number[],
  l2: number,
): number {
  let loss = 0;
  for (let i = 0; i < zs.length; i++) {
    let z = intercept;
    for (let j = 0; j < weights.length; j++) z += weights[j] * zs[i][j];
    const p = Math.min(Math.max(sigmoid(z), 1e-12), 1 - 1e-12);
    loss -= ys[i] * Math.log(p) + (1 - ys[i]) * Math.log(1 - p);
  }
  return loss / zs.length + (l2 / 2) * weights.reduce((sum, w) => sum + w * w, 0);
}
