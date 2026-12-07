/**
 * What a member's app may say, as patterns. Two readers use them.
 *
 * The scan of the member pages' own source (src/app/my/wording.test.ts)
 * uses the SOURCE_ rules, exactly as they were when that test held them
 * itself. They match inside words on purpose: in source code a forbidden
 * word hides inside an identifier, and a broad match costs nothing there.
 *
 * A parlour's own wording, before a receipt is placed in a member's app,
 * is read by the WORDING_ rules, which match whole words. The broad rules
 * would hold every receipt for a member named Buyisiwe, or of a parlour
 * named Mbuyisa Funerals, and a parlour told its own name is not allowed
 * would be right to stop trusting the check.
 *
 * This file is not in the source scan's list: it holds the forbidden words
 * as patterns, and would fail its own test.
 */

/** The scan of member page source (src/app/my/wording.test.ts), unchanged from what it was. */
export const SOURCE_STANDING = /laps|cancel(l)?ed|terminat|no longer covered|cover has ended/i;
export const SOURCE_TITLE = /\b(Mr|Mrs|Ms|Miss|Dr|Dear)\b\.?\s/;
export const SOURCE_OFFER = /upgrade|top up|add (a|more) (person|people|cover)|special offer|buy/i;

/** The same rules for a parlour's own wording, by word, so names such as Buyisiwe Mbuyisa are never caught. */
export const WORDING_STANDING = /\b(laps(e|ed|es|ing)|cancel(l)?ed|terminat\w*)\b|no longer covered|cover has ended/i;
export const WORDING_TITLE = /\b(Mr|Mrs|Ms|Miss|Dr|Dear)\b\.?\s/;
export const WORDING_OFFER = /\b(upgrade|top up|special offer|buy)\b|\badd (a|more) (person|people|cover)\b/i;
/**
 * Nobody can reply in the app. "STOP" is matched in capitals only, as an
 * SMS keyword is written: "stop by the office" is not asking for a reply.
 */
export const WORDING_REPLY = [/\breply\b/i, /\bSTOP\b/];

export type WordingProblem = "STANDING" | "TITLE" | "OFFER" | "REPLY";

const WORDING_PROBLEMS: readonly WordingProblem[] = ["STANDING", "TITLE", "OFFER", "REPLY"];

const PLACEHOLDER = /\{[a-z_]+\}/g;

function problemsIn(text: string, rules: { title: boolean }): Set<WordingProblem> {
  const found = new Set<WordingProblem>();
  if (WORDING_STANDING.test(text)) found.add("STANDING");
  if (rules.title && WORDING_TITLE.test(text)) found.add("TITLE");
  if (WORDING_OFFER.test(text)) found.add("OFFER");
  if (WORDING_REPLY.some((rule) => rule.test(text))) found.add("REPLY");
  return found;
}

/**
 * What stops a parlour's wording from being placed in a member's app. It reads
 * the template with every {placeholder} replaced by a space, never a rendered
 * body: a member's or a parlour's name is data, not wording. The parlour's
 * how-to-pay text is read only when the template uses {how_to_pay}. It is
 * read without the title rule, because "12 Dr Beyers Naude Drive" is an
 * address.
 *
 * Empty means the wording may be placed. The order is fixed, so the office
 * reads the problems the same way every time.
 */
export function appWordingProblems(templateBody: string, howToPay: string | null): WordingProblem[] {
  const found = problemsIn(templateBody.replace(PLACEHOLDER, " "), { title: true });
  if (howToPay && templateBody.includes("{how_to_pay}")) {
    for (const problem of problemsIn(howToPay, { title: false })) found.add(problem);
  }
  return WORDING_PROBLEMS.filter((problem) => found.has(problem));
}

/** What the office reads on /messages when the receipt's wording would be held. */
export const WORDING_PROBLEM_SENTENCE: Record<WordingProblem, string> = {
  STANDING:
    "It says something about whether cover holds. The member's app never does: that is for you or your underwriter to say, in your own letter.",
  TITLE: "It puts a title before a name. The app uses names as recorded.",
  OFFER: "It offers something. Nothing in the member's app sells.",
  REPLY: "It asks for a reply. Nobody can reply in the app.",
};
