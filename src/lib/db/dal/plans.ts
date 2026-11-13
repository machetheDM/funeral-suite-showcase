import type { Plan } from "@/generated/prisma/client";
import { planProblem, sortPlans, type PlanInput } from "@/lib/plans";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { BOOK_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PLAN_SETTINGS_ROLES, rethrowRosterName } from "./shared";

/**
 * The parlour's plans. Anyone who works the book reads them; only the
 * owner adds one or stops offering one, as only the owner sets up
 * messages: a plan is what the parlour sells, and its terms are frozen
 * once saved.
 */
export type PlansDal = {
  /** Every plan, those offered first in listing order, then the retired, newest retired first. */
  list(): Promise<PlanLine[]>;
  add(input: PlanInput): Promise<Plan>;
  /** Once. Members on it keep it. */
  retire(planId: string): Promise<Plan>;
};

/**
 * A plan with how many members are on it. Counted, not stored: a stored
 * count is one more number to drift from the book.
 */
export type PlanLine = Plan & { members: number };

export function makePlansDal(tx: TenantClient, actor: Actor, context: AccessContext): PlansDal {
  return {
    async list() {
      await assertRole(actor, context, BOOK_ROLES, "Plan");
      const rows = await tx.plan.findMany({ include: { _count: { select: { members: true } } } });
      const lines: PlanLine[] = rows.map(({ _count, ...plan }) => ({ ...plan, members: _count.members }));
      const offered = sortPlans(lines.filter((plan) => plan.retiredAt === null));
      const retired = lines
        .filter((plan) => plan.retiredAt !== null)
        .sort((a, b) => (b.retiredAt?.getTime() ?? 0) - (a.retiredAt?.getTime() ?? 0));
      await record(tx, actor, context, "READ", "Plan", null, {
        offered: offered.length,
        retired: retired.length,
      });
      return [...offered, ...retired];
    },
    async add(input) {
      await assertRole(actor, context, PLAN_SETTINGS_ROLES, "Plan");
      const problem = planProblem(input);
      if (problem) throw new Refusal(problem.error);
      // Asked first so the owner reads which name is taken. The partial
      // unique index (Plan_one_offered_per_name) is still the rule, for
      // two owners saving the same name at once.
      const clash = await tx.plan.findFirst({
        where: { retiredAt: null, name: { equals: input.name, mode: "insensitive" } },
        select: { id: true },
      });
      const taken = `A plan called ${input.name} is already offered. Give this one another name, or stop offering that one first.`;
      if (clash) throw new Refusal(taken);
      const row = await tx.plan
        .create({
          data: {
            tenantId: actor.tenantId,
            name: input.name,
            tier: input.tier,
            monthlyPremiumCents: input.monthlyPremiumCents,
            coverAmountCents: input.coverAmountCents,
            benefits: input.benefits,
            createdByUserId: actor.userId,
          },
        })
        .catch((error: unknown) => rethrowRosterName(error, taken));
      await record(tx, actor, context, "CREATE", "Plan", row.id, { tier: row.tier });
      return row;
    },
    async retire(planId) {
      await assertRole(actor, context, PLAN_SETTINGS_ROLES, "Plan", planId);
      const existing = await tx.plan.findUnique({
        where: { id: planId },
        include: { _count: { select: { members: true } } },
      });
      if (!existing) throw new Refusal("That plan is not one of this parlour's.");
      if (existing.retiredAt) throw new Refusal("This plan is already no longer offered.");
      // The database sets the moment (app_plan_frozen), so a retirement
      // cannot be backdated. Members on it keep it, and their benefits.
      const row = await tx.plan.update({
        where: { id: planId },
        data: { retiredAt: new Date(), retiredByUserId: actor.userId },
      });
      await record(tx, actor, context, "UPDATE", "Plan", planId, {
        retired: true,
        members: existing._count.members,
      });
      return row;
    },
  };
}
