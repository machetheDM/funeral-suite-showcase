import type { OverviewInput } from "@/lib/overview";
import { parlourDayBounds, parlourDayOf } from "@/lib/parlour-time";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { BOOK_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PREMIUM_STEPS } from "./shared";

export type OverviewDal = {
  /**
   * The rows the owner's overview is counted from: the book, the cases,
   * this month's funeral money, the coming week's services. One visit,
   * one audit entry. A driver is refused: the book is in here.
   */
  rows(now: Date): Promise<Omit<OverviewInput, "now">>;
};

export function makeOverviewDal(tx: TenantClient, actor: Actor, context: AccessContext): OverviewDal {
  return {
    async rows(now) {
      await assertRole(actor, context, BOOK_ROLES, "Tenant", null, "overview");
      const today = parlourDayBounds(parlourDayOf(now));
      if (!today) throw new Refusal("The overview could not work out today's date.");
      // Wide enough to hold the parlour's month whatever day it is. The
      // overview picks the month itself, by the parlour's clock.
      const monthAgo = new Date(today.start.getTime() - 32 * 86_400_000);
      const weekAhead = new Date(today.start.getTime() + 8 * 86_400_000);

      const book = await tx.member.findMany({
        orderBy: { fullName: "asc" },
        select: {
          id: true,
          membershipNo: true,
          fullName: true,
          monthlyPremiumCents: true,
          createdAt: true,
          premiumChanges: PREMIUM_STEPS,
          premiums: { select: { kind: true, amountCents: true, period: true } },
        },
      });
      const cases = await tx.case.findMany({ select: { status: true, openedAt: true } });
      const payments = await tx.payment.findMany({
        where: { receivedAt: { gte: monthAgo } },
        select: { kind: true, amountCents: true, receivedAt: true },
      });
      const services = await tx.serviceEvent.findMany({
        where: { startsAt: { gte: today.start, lt: weekAhead } },
        select: { startsAt: true, venue: true, staffId: true, vehicleId: true },
      });
      const inColdRoom = await tx.mortuaryStay.count({ where: { releasedAt: null } });
      const collectionsToDo = await tx.collectionJob.count({
        where: { status: { in: ["PENDING", "ASSIGNED"] } },
      });
      const intakeWaiting = await tx.intakeDraft.count({ where: { status: "OPEN" } });
      const openClaims = await tx.claim.findMany({
        where: { status: "OPEN" },
        select: { slaDueAt: true },
      });
      // One entry. It names no family: these are counts, and the screens
      // behind them record their own reads when somebody opens one.
      await record(tx, actor, context, "READ", "Tenant", actor.tenantId, {
        overview: true,
        members: book.length,
        cases: cases.length,
      });
      return { book, cases, payments, services, inColdRoom, collectionsToDo, intakeWaiting, openClaims };
    },
  };
}
