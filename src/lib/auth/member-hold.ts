import type { MemberPrincipal } from "@/lib/db/member";
import { FAMILY_CASES, withFamilyCases } from "@/lib/db/family-cases";
import { withMember, type MemberPlanList } from "@/lib/db/member-dal";
import { withTenant } from "@/lib/db/tenant-context";
import { listsAnotherPlan } from "@/lib/member-cover";
import { familyHold, type FamilyHold } from "@/lib/member-messages";
import { SHOW_OTHER_PLANS } from "@/lib/member-words";
import { recordForMember } from "./member-audit";

/**
 * Whether a member's family is held for a funeral or a claim, asked for the
 * member's own app, and the parlour's plans shown only when it is not.
 *
 * WHY THIS RUNS AS app_user AND NOT AS app_member
 *
 * The question is about the family's funeral cases, and a member's role
 * holds nothing on Case: a case file names the deceased, the informant and
 * what was said on the first call, none of which is the member's to read on
 * a phone. So it is asked here as app_user inside the member's parlour, as
 * member-push.ts reads a phone's notification permission, and only the
 * answer goes back to the page. This is the fifth place that acts for a
 * member as app_user.
 *
 * Every query names the member explicitly, because row-level security here
 * keeps the parlour, not the member. The read is recorded as the member
 * (member-audit.ts), with whether the family was held and nothing else.
 *
 * WHY NOT app_message_hold_reason
 *
 * The database's own answer puts a recorded stop first: a family who asked
 * for messages to stop and then lost somebody reads as STOPPED, and the
 * funeral behind it is never asked about. Messages need only "held or
 * not". The plans need the funeral itself, so this asks familyHold, the
 * same questions in the same order (hold-parity.test.ts holds it to the
 * database's), with the stop left out. A stop is about messages; it does
 * not hide anything in the member's own app.
 */

/** The family's reasons that are a person: a funeral or a claim, open or recent. */
export type BereavementHold = Exclude<FamilyHold, "STOPPED">;

type MemberContext = { purpose: string; route: string };

/**
 * Why the member's family is held for a funeral or a claim, or null.
 * NO_MEMBER when the parlour no longer has them, which shows nothing
 * rather than guessing.
 */
export async function bereavementHold(
  member: MemberPrincipal,
  context: MemberContext,
  now: Date = new Date(),
): Promise<BereavementHold | "NO_MEMBER" | null> {
  return withTenant(member.tenantId, async (tx) => {
    const settings = await tx.messageSettings.findUnique({
      where: { tenantId: member.tenantId },
      select: { holdDaysAfterClaim: true },
    });
    // The funerals on their cover, named by their claims, and the ones they
    // are arranging as an informant the office linked to them: a member
    // arranging a sibling's funeral is not offered plans that week either.
    const row = await tx.member.findUnique({
      where: { id: member.memberId },
      select: FAMILY_CASES,
    });
    const hold = row
      ? familyHold(
          { ...withFamilyCases(row), messagesStoppedAt: null },
          now,
          // The database's default when a parlour has saved no settings.
          settings?.holdDaysAfterClaim ?? 30,
        )
      : "NO_MEMBER";
    await recordForMember(tx, member.tenantId, member.memberId, context, {
      action: "READ",
      entity: "Member",
      entityId: member.memberId,
      meta: { familyHeld: hold !== null },
    });
    // familyHold never answers STOPPED with the stop left out.
    return hold === "STOPPED" ? null : hold;
  });
}

/**
 * The parlour's plans for the member's app, or null when none is to be
 * shown: the switch is off, the family is held for a funeral or a claim,
 * or the parlour lists no plan but the member's own. Null means the Plan
 * tab (/my/plan) shows the member's own plan and nothing under it.
 *
 * The family is asked about first, and a held family's app never reads the
 * plans at all.
 */
export async function otherPlansFor(
  member: MemberPrincipal,
  context: MemberContext,
  now: Date = new Date(),
): Promise<MemberPlanList | null> {
  if (!SHOW_OTHER_PLANS) return null;
  if ((await bereavementHold(member, context, now)) !== null) return null;
  const list = await withMember(member, context, (dal) => dal.plans());
  return listsAnotherPlan(list.plans, list.ownPlanId) ? list : null;
}
