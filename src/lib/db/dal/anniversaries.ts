import type { AnniversaryOptIn } from "@/generated/prisma/client";
import { isAnniversaryMonthDay } from "@/lib/anniversary";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { assertTrialPhone, parlourKind, personName } from "./shared";

export type AnniversariesDal = {
  /**
   * Records that this person asked to be reminded. The phone is only what
   * was typed here. The informant's number and marketing consent are not
   * this permission.
   */
  record(
    caseId: string,
    input: { fullName: string; phone?: string | null; monthDay: string },
  ): Promise<AnniversaryOptIn>;
  withdraw(id: string): Promise<AnniversaryOptIn>;
  forCase(caseId: string): Promise<AnniversaryOptIn[]>;
  dueThisMonth(today: string): Promise<
    Array<
      AnniversaryOptIn & {
        case: { id: string; reference: string; deceased: { fullName: string } | null };
      }
    >
  >;
};

export function makeAnniversariesDal(tx: TenantClient, actor: Actor, context: AccessContext): AnniversariesDal {
  return {
    async record(caseId, input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "AnniversaryOptIn", caseId);
      const fullName = input.fullName.trim();
      const phone = input.phone?.trim() || null;
      const monthDay = input.monthDay.trim();
      if (!fullName) throw new Refusal("Record the name as they gave it.");
      if (!isAnniversaryMonthDay(monthDay)) {
        throw new Refusal("The anniversary needs a real month and day, written 09-26.");
      }
      const existing = await tx.case.findUnique({ where: { id: caseId }, select: { id: true } });
      if (!existing) throw new Refusal("Case not found in this parlour.");
      const parlour = await parlourKind(tx, actor.tenantId);
      assertTrialPhone(parlour, phone);
      const row = await tx.anniversaryOptIn.create({
        data: {
          tenantId: actor.tenantId,
          caseId,
          fullName: personName(parlour, fullName),
          phone,
          monthDay,
          recordedByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "CREATE", "AnniversaryOptIn", row.id, { caseId, monthDay });
      return row;
    },
    async withdraw(id) {
      await assertRole(actor, context, CASE_FILE_ROLES, "AnniversaryOptIn", id);
      const row = await tx.anniversaryOptIn.findUnique({ where: { id } });
      if (!row) throw new Refusal("That reminder is not in this parlour.");
      if (row.withdrawnAt) return row;
      const updated = await tx.anniversaryOptIn.update({
        where: { id },
        data: { withdrawnAt: new Date() },
      });
      await record(tx, actor, context, "UPDATE", "AnniversaryOptIn", id, { withdrawn: true });
      return updated;
    },
    async forCase(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "AnniversaryOptIn", caseId);
      return tx.anniversaryOptIn.findMany({
        where: { caseId },
        orderBy: { recordedAt: "desc" },
      });
    },
    async dueThisMonth(today) {
      await assertRole(actor, context, CASE_FILE_ROLES, "AnniversaryOptIn");
      const month = today.slice(5, 7);
      const rows = await tx.anniversaryOptIn.findMany({
        where: { withdrawnAt: null, monthDay: { startsWith: `${month}-` } },
        orderBy: [{ monthDay: "asc" }, { fullName: "asc" }],
        include: {
          case: { select: { id: true, reference: true, deceased: { select: { fullName: true } } } },
        },
      });
      await record(tx, actor, context, "READ", "AnniversaryOptIn", null, { month, count: rows.length });
      return rows;
    },
  };
}
