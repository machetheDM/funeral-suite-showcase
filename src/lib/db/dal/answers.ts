import type { StaffBrief } from "@/lib/staff-answers";
import type { Actor } from "../actor";
import { BOOK_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PREMIUM_STEPS } from "./shared";

export type AnswersDal = {
  /**
   * The parlour's own price list, waiting period, book, and open claims.
   * No model is called. A driver is refused because the book is in here.
   */
  brief(): Promise<StaffBrief>;
};

export function makeAnswersDal(tx: TenantClient, actor: Actor, context: AccessContext): AnswersDal {
  return {
    async brief() {
      await assertRole(actor, context, BOOK_ROLES, "Tenant", null, "overview");
      const branding = await tx.tenantBranding.findUnique({
        where: { tenantId: actor.tenantId },
        select: { waitingPeriodDays: true },
      });
      const stock = await tx.stockItem.findMany({
        orderBy: { name: "asc" },
        select: { name: true, unit: true, unitPriceCents: true, quantityOnHand: true },
      });
      const members = await tx.member.findMany({
        orderBy: { fullName: "asc" },
        select: {
          fullName: true,
          membershipNo: true,
          monthlyPremiumCents: true,
          createdAt: true,
          premiumChanges: PREMIUM_STEPS,
          premiums: { select: { kind: true, amountCents: true, period: true } },
        },
      });
      const claims = await tx.claim.findMany({
        where: { status: "OPEN" },
        orderBy: { slaDueAt: "asc" },
        select: {
          slaDueAt: true,
          member: { select: { fullName: true, membershipNo: true } },
        },
      });
      await record(tx, actor, context, "READ", "Tenant", actor.tenantId, {
        answers: true,
        members: members.length,
        stock: stock.length,
      });
      const brief: StaffBrief = {
        waitingPeriodDays: branding?.waitingPeriodDays ?? null,
        stock: stock.map((item) => ({
          name: item.name,
          unit: item.unit,
          unitPriceCents: item.unitPriceCents,
          quantityOnHand: item.quantityOnHand.toString(),
        })),
        members,
        openClaims: claims.map((claim) => ({
          memberName: claim.member.fullName,
          membershipNo: claim.member.membershipNo,
          slaDueAt: claim.slaDueAt,
        })),
      };
      return brief;
    },
  };
}
