import type { TenantKind, UserRole } from "@/generated/prisma/client";
import { INSIGHTS_CALL_DAYS, buildInsights, type Insights } from "@/lib/insights";
import { parlourDayBounds, parlourDayOf } from "@/lib/parlour-time";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { FAMILY_CASES, withFamilyCases } from "../family-cases";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PREMIUM_STEPS } from "./shared";

export type InsightsDal = {
  /**
   * The owner's Insights figures (src/lib/insights.ts), counted from the
   * book, the calls of the last 44 days and every claim, with the kind
   * of parlour they were counted in. One visit, one audit entry, counts
   * only. The owner only: it reads the whole book and names members to
   * phone.
   */
  figures(now: Date): Promise<Insights & { kind: TenantKind }>;
};

/**
 * Insights is the owner's, as asked: the business as a whole, with names of
 * members to phone in it. The nav hides it from other roles; this refuses
 * them, and the refusal is recorded.
 */
export const INSIGHTS_ROLES = ["OWNER"] as const satisfies readonly UserRole[];

export function makeInsightsDal(tx: TenantClient, actor: Actor, context: AccessContext): InsightsDal {
  return {
    async figures(now) {
      await assertRole(actor, context, INSIGHTS_ROLES, "Tenant");
      const today = parlourDayBounds(parlourDayOf(now));
      if (!today) throw new Refusal("Insights could not work out today's date.");
      const tenant = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { kind: true } });
      if (!tenant) throw new Refusal("This parlour could not be read.");
      const settings = await tx.messageSettings.findUnique({
        where: { tenantId: actor.tenantId },
        select: { holdDaysAfterClaim: true },
      });
      // No plan, no consent to be messaged and nothing about health or
      // age is read: nothing on the page may suggest selling, and a field
      // that is not read cannot be.
      const members = await tx.member.findMany({
        select: {
          id: true,
          membershipNo: true,
          fullName: true,
          monthlyPremiumCents: true,
          createdAt: true,
          messagePhone: true,
          callConsent: true,
          messagesStoppedAt: true,
          premiumChanges: PREMIUM_STEPS,
          premiums: {
            select: { kind: true, amountCents: true, period: true, createdAt: true, recordedByUserId: true },
          },
          // The family's funerals and claims, as the follow-up list and the
          // reminders read them, so a family held there is held here.
          ...FAMILY_CASES,
        },
      });
      const calls = await tx.memberCall.findMany({
        where: { calledAt: { gte: new Date(now.getTime() - INSIGHTS_CALL_DAYS * 86_400_000) } },
        select: { memberId: true, calledAt: true, outcome: true, calledByUserId: true },
      });
      const claims = await tx.claim.findMany({
        select: { status: true, openedAt: true, slaDueAt: true, decidedAt: true, decidedByUserId: true },
      });
      const casesOpenedToday = await tx.case.count({ where: { openedAt: { gte: today.start, lt: today.end } } });
      // A trial's seeded history is credited to its made-up office
      // sign-in. "Recorded today by your staff" leaves that sign-in out, so
      // a trial provisioned this morning does not read as a day's work.
      const examples = await tx.user.findMany({ where: { exampleOnly: true }, select: { id: true } });
      // Only a trial has account holders its staff added, and the figure
      // is left off the page anywhere else rather than shown as nothing.
      const holdersAddedToday =
        tenant.kind === "TRIAL"
          ? await tx.trialAccountHolder.count({
              where: { origin: "STAFF", addedAt: { gte: today.start, lt: today.end } },
            })
          : null;
      const insights = buildInsights(
        {
          members: members.map(withFamilyCases),
          calls,
          claims,
          casesOpenedToday,
          holdDaysAfterClaim: settings?.holdDaysAfterClaim ?? 30,
          exampleUserIds: examples.map((user) => user.id),
          holdersAddedToday,
        },
        now,
      );
      // One entry, counts only. The entity is Member because the page
      // names up to eight members to phone; their names stay out of the
      // trail, as on the follow-up list, and a held family is never in it.
      await record(tx, actor, context, "READ", "Member", null, {
        insights: true,
        members: members.length,
        calls: calls.length,
        claims: claims.length,
        named: insights.suggestions.reduce((sum, row) => sum + (row.toPhone?.length ?? 0), 0),
      });
      return { ...insights, kind: tenant.kind };
    },
  };
}
