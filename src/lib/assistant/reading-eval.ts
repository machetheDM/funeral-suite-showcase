/**
 * How a reading is scored against what a person would have typed
 * (scripts/eval-readings.ts runs it; evals/readings/ holds the cases).
 *
 * A field is one of four things, and they are not equally bad:
 *
 * - right: what was expected.
 * - blank: nothing offered where something was expected. A person types it,
 *   as they did before the model.
 * - wrong: something offered that is not what was expected. A person has
 *   to notice, and if they do not, it is printed on a burial order.
 * - invented: something offered where nothing should have been, such as a
 *   name made from "Gogo". Wrong, with nothing on the page to check it by.
 *
 * So the number that says whether a reader may be used is wrong plus
 * invented, which should be nought; blank is the price of using it.
 */

import { wilson, type Proportion } from "../stats";

export type FieldVerdict = "right" | "blank" | "wrong" | "invented" | "none";

export type FieldKind = "name" | "id" | "date" | "phone" | "place";

const plain = (text: string) =>
  text
    .toLocaleLowerCase("en-ZA")
    .replace(/[.,;:!?'’()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Words of three letters or more, for comparing places written two ways. */
const words = (text: string) => plain(text).split(/[\s-]+/).filter((word) => word.length >= 3);

/** Whether two values say the same thing, by the field's own rule. */
export function sameValue(kind: FieldKind, expected: string, got: string): boolean {
  switch (kind) {
    case "phone":
      return expected.replace(/\D/g, "") === got.replace(/\D/g, "");
    case "id":
    case "date":
      return expected.trim() === got.trim();
    case "place": {
      // "Ga-Masemola" and "Home, Ga-Masemola" name the same place: every
      // word of the expected place is in what was read.
      const read = new Set(words(got));
      return words(expected).every((word) => read.has(word));
    }
    case "name":
      return plain(expected) === plain(got);
  }
}

export function fieldVerdict(kind: FieldKind, expected: string | null, got: string | null): FieldVerdict {
  if (expected === null) return got === null ? "none" : "invented";
  if (got === null) return "blank";
  return sameValue(kind, expected, got) ? "right" : "wrong";
}

export type Tally = Record<FieldVerdict, number>;

export const emptyTally = (): Tally => ({ right: 0, blank: 0, wrong: 0, invented: 0, none: 0 });

/** Per field, how many cases came out each way. */
export function tallyFields<F extends string>(
  fields: Readonly<Record<F, FieldKind>>,
  cases: ReadonlyArray<{ expected: Record<F, string | null>; got: Record<F, string | null> | null }>,
): Record<F, Tally> {
  const out = {} as Record<F, Tally>;
  for (const field of Object.keys(fields) as F[]) out[field] = emptyTally();
  for (const item of cases) {
    for (const field of Object.keys(fields) as F[]) {
      const verdict = fieldVerdict(fields[field], item.expected[field], item.got ? item.got[field] : null);
      out[field][verdict] += 1;
    }
  }
  return out;
}

/** The dangerous ones: offered and not what a person would have typed. */
export function misreadCount(tallies: Record<string, Tally>): number {
  return Object.values(tallies).reduce((sum, tally) => sum + tally.wrong + tally.invented, 0);
}

/**
 * The misread rate among the fields a reader offered (right, wrong or
 * invented), with its 95% Wilson interval.
 *
 * "Misread fields: 0" is the target, and on a small set it is a weak claim.
 * Nought of fifteen offered fields allows a true rate of up to about one in
 * five; nought of four hundred, under one in a hundred. The top of the
 * interval is the honest headline: "no worse than this, as far as these
 * cases can tell".
 */
export function misreadRate(tallies: Record<string, Tally>): Proportion {
  let offered = 0;
  for (const tally of Object.values(tallies)) offered += tally.right + tally.wrong + tally.invented;
  return wilson(misreadCount(tallies), offered);
}

/**
 * How many offered fields, all read rightly, it takes before the top of the
 * 95% interval falls to `ceiling`. Wilson's upper bound at nought of n is
 * z²/(n + z²), so n = z²(1 − ceiling)/ceiling. It is how many specimens to
 * draw before a reader can be called safe to a stated rate.
 */
export function fieldsNeededFor(ceiling: number, z = 1.96): number {
  if (!(ceiling > 0 && ceiling < 1)) throw new Error("The ceiling is a share between nought and one.");
  return Math.ceil((z * z * (1 - ceiling)) / ceiling);
}

/** Words of a draft that the family's words forbid, such as the cause of death or an offer. */
export function forbiddenIn(draft: string, forbidden: readonly string[]): string[] {
  const lower = draft.toLocaleLowerCase("en-ZA");
  return forbidden.filter((phrase) => lower.includes(phrase.toLocaleLowerCase("en-ZA")));
}

/** US dollars for tokens at a model's list price per million, or null for a model this does not know. */
export const PRICES_PER_MILLION: Readonly<Record<string, { input: number; output: number }>> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
};

export function dollars(model: string, inputTokens: number, outputTokens: number): number | null {
  const price = PRICES_PER_MILLION[model];
  return price ? (inputTokens * price.input + outputTokens * price.output) / 1_000_000 : null;
}

/** Image tokens as the provider counts them, roughly: width times height over 750. */
export function imageTokens(width: number, height: number): number {
  return Math.ceil((width * height) / 750);
}
