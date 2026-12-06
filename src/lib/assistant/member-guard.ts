import {
  WORDING_OFFER,
  WORDING_STANDING,
  WORDING_TITLE,
  type WordingProblem,
} from "@/lib/member-wording-rules";

/**
 * The last check before a model's words reach a member's phone.
 *
 * docs/ARCHITECTURE.md §5 says nothing a model writes reaches a family
 * without a person approving it. A member's assistant answers on the spot,
 * so nobody can read each answer first. What stands in for that person is
 * this: the same whole-word rules a parlour's own wording is held to before
 * a receipt is placed in the app (member-wording-rules.ts). An answer that
 * says anything about whether cover holds, puts a title before a name, or
 * offers something is not shown. The member reads a fixed sentence with
 * the parlour's number instead, and the audit row says which rule held it.
 *
 * The REPLY rule is left out: in a conversation the member does reply.
 *
 * The parlour's own name and address, and the member's name, are blanked
 * before the check, for the reason the parlour's wording check blanks its
 * placeholders: "12 Dr Beyers Naude Drive" is an address, not a title.
 *
 * It is a word check, and it reads English. An answer in another language
 * would pass it unread, which is why the prompt asks for plain English
 * (docs/THREAT-MODEL.md lists this gap).
 */

const CHECKED: readonly WordingProblem[] = ["STANDING", "TITLE", "OFFER"];

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function memberAnswerProblems(answer: string, known: readonly (string | null | undefined)[] = []): WordingProblem[] {
  let text = answer;
  for (const value of known) {
    if (value && value.trim()) text = text.replace(new RegExp(escape(value.trim()), "gi"), " ");
  }
  const found = new Set<WordingProblem>();
  if (WORDING_STANDING.test(text)) found.add("STANDING");
  if (WORDING_TITLE.test(text)) found.add("TITLE");
  if (WORDING_OFFER.test(text)) found.add("OFFER");
  return CHECKED.filter((problem) => found.has(problem));
}
