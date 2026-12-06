import type { TenantKind } from "@/generated/prisma/client";
import { buildMonthEnd, type MonthEnd } from "@/lib/month-end";
import { scheduleRows, type ScheduleRow } from "@/lib/underwriter-schedule";
import { parlourMonthBounds } from "@/lib/money-export";
import { parlourDayOf } from "@/lib/parlour-time";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import type { TenantClient } from "../tenant-context";
import { makeAccountDal } from "./account";
import { assertRole, record, type AccessContext } from "./audit";
import { INSIGHTS_ROLES } from "./insights";

export type MonthEndDal = {
  /**
   * One closed parlour month as it stood when it ended (src/lib/month-end.ts).
   * The owner's, as Insights is. A month still running, or one before the
   * parlour existed, is refused rather than shown half counted.
   */
  figures(period: string, now: Date): Promise<MonthEnd & { kind: TenantKind; parlour: string }>;
  /**
   * The underwriter's schedule for one closed month: every covered life,
   * by name as recorded, with the month's premium on the main member's
   * row (src/lib/underwriter-schedule.ts). The owner's, and recorded as an
   * EXPORT: these are members' and dependants' names leaving the system.
   */
  underwriterSchedule(period: string, now: Date): Promise<{ slug: string; kind: TenantKind; rows: ScheduleRow[] }>;
};

function closedMonth(period: string, now: Date): { start: Date; end: Date } {
  const bounds = parlourMonthBounds(period);
  if (!bounds) throw new Refusal("Choose a month.");
  if (bounds.end.getTime() > now.getTime() || period >= parlourDayOf(now).slice(0, 7)) {
    throw new Refusal("That month has not ended yet. A month-end page is for a month that is over.");
  }
  return bounds;
}

export function makeMonthEndDal(tx: TenantClient, actor: Actor, context: AccessContext): MonthEndDal {
  return {
    async figures(period, now) {
      await assertRole(actor, context, INSIGHTS_ROLES, "Tenant");
      const bounds = closedMonth(period, now);
      const tenant = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { kind: true, name: true } });
      if (!tenant) throw new Refusal("This parlour could not be read.");
      // Who joined, what they owed and paid, and when each was recorded.
      // No name, phone, plan or anything about health or age is read: the
      // page leaves the building, and a field not read cannot be printed.
      const members = await tx.member.findMany({
        where: { createdAt: { lt: bounds.end } },
        select: {
          id: true,
          monthlyPremiumCents: true,
          createdAt: true,
          premiumChanges: { orderBy: { recordedAt: "asc" }, select: { fromPeriod: true, previousCents: true, recordedAt: true } },
          premiums: { where: { createdAt: { lt: bounds.end } }, select: { kind: true, amountCents: true, period: true, createdAt: true } },
        },
      });
      const calls = await tx.memberCall.findMany({
        where: { calledAt: { gte: bounds.start, lt: bounds.end } },
        select: { memberId: true, calledAt: true, outcome: true },
      });
      const claims = await tx.claim.findMany({
        where: { openedAt: { lt: bounds.end } },
        select: { openedAt: true, decidedAt: true, slaDueAt: true },
      });
      const { rows } = await makeAccountDal(tx, actor, context).moneyForMonth(period);
      const figures = buildMonthEnd({
        period,
        start: bounds.start,
        end: bounds.end,
        members: members.map((member) => ({ ...member, joinedPeriod: parlourDayOf(member.createdAt).slice(0, 7) })),
        calls,
        claims,
        money: rows,
      });
      // One entry, counts only, as Insights writes.
      await record(tx, actor, context, "READ", "Member", null, {
        monthEnd: period,
        members: members.length,
        calls: calls.length,
        claims: claims.length,
      });
      return { ...figures, kind: tenant.kind, parlour: tenant.name };
    },
    async underwriterSchedule(period, now) {
      await assertRole(actor, context, INSIGHTS_ROLES, "Tenant");
      const bounds = closedMonth(period, now);
      const tenant = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { kind: true, slug: true } });
      if (!tenant) throw new Refusal("This parlour could not be read.");
      // Names as recorded, the plan and what was paid: what the schedule
      // carries, and nothing else. No phone, consent, health or age.
      const members = await tx.member.findMany({
        where: { createdAt: { lt: bounds.end } },
        select: {
          id: true,
          membershipNo: true,
          fullName: true,
          monthlyPremiumCents: true,
          coverStartedOn: true,
          createdAt: true,
          plan: { select: { name: true, coverAmountCents: true } },
          dependants: { select: { fullName: true, relation: true, createdAt: true, removedAt: true } },
          premiumChanges: { orderBy: { recordedAt: "asc" }, select: { fromPeriod: true, previousCents: true, recordedAt: true } },
          premiums: { where: { createdAt: { lt: bounds.end } }, select: { kind: true, amountCents: true, period: true, createdAt: true } },
        },
      });
      const rows = scheduleRows(
        members.map((member) => ({ ...member, joinedPeriod: parlourDayOf(member.createdAt).slice(0, 7) })),
        period,
        bounds.end,
      );
      await record(tx, actor, context, "EXPORT", "Member", null, {
        underwriterSchedule: period,
        lives: rows.length,
        mainMembers: rows.filter((row) => row.life === "MAIN").length,
      });
      return { slug: tenant.slug, kind: tenant.kind, rows };
    },
  };
}
