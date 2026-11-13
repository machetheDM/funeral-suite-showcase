import type { Prisma } from "@/generated/prisma/client";
import type { CaseFact } from "@/lib/member-messages";

/**
 * The family's funeral cases and claims, as every caller of familyHold
 * reads them: the reminder list, the follow-up list, the member app's hold
 * check and hold-parity.test.ts.
 *
 * One select, in one place, because the database's own answer
 * (app_message_hold_reason) asks three ways a case is the family's: on the
 * member's cover (Case.memberId), named by one of their claims, or a funeral
 * they are arranging as the informant a person linked to them
 * (Informant.memberId, migration 20261010090000). Each loader used to spell
 * out its own select. A fourth that forgot the third way would let the
 * office's list name a member the call guard then refuses, or the member
 * app offer plans to somebody whose receipts it holds, and hold-parity
 * would not notice, because it tested only its own copy. It now tests this.
 */
export const FAMILY_CASES = {
  claims: { select: { status: true, openedAt: true, case: { select: { status: true, openedAt: true } } } },
  coverCases: { select: { status: true, openedAt: true } },
  arranging: { select: { case: { select: { status: true, openedAt: true } } } },
} satisfies Prisma.MemberSelect;

type FamilyCaseRows = {
  coverCases: readonly CaseFact[];
  arranging: readonly { case: CaseFact }[];
};

/**
 * A row read with FAMILY_CASES, with the cases on the member's cover and
 * the ones they are arranging put together as `cases`, the shape familyHold
 * takes. A funeral they are arranging holds them exactly as one on their
 * cover does, so the two are not told apart past this point.
 */
export function withFamilyCases<T extends FamilyCaseRows>(
  row: T,
): Omit<T, keyof FamilyCaseRows> & { cases: CaseFact[] } {
  const { coverCases, arranging, ...rest } = row;
  return { ...rest, cases: [...coverCases, ...arranging.map((informant) => informant.case)] };
}
