import type { CaseReview } from "@/generated/prisma/client";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { assertTrialPhone, parlourKind, personName } from "./shared";

export type ReviewsDal = {
  /**
   * Writes down words the family already gave. A referral phone is only
   * the number typed with a name. Nothing here is shown on the family page.
   */
  record(
    caseId: string,
    input: { body: string; referralName?: string | null; referralPhone?: string | null },
  ): Promise<CaseReview>;
  forCase(caseId: string): Promise<CaseReview[]>;
};

export function makeReviewsDal(tx: TenantClient, actor: Actor, context: AccessContext): ReviewsDal {
  return {
    async record(caseId, input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "CaseReview", caseId);
      const body = input.body.trim();
      const referralName = input.referralName?.trim() || null;
      const referralPhone = input.referralPhone?.trim() || null;
      if (!body) throw new Refusal("Write down the words they gave.");
      if (referralPhone && !referralName) {
        throw new Refusal("A referral needs the person's name as they gave it.");
      }
      const existing = await tx.case.findUnique({ where: { id: caseId }, select: { id: true } });
      if (!existing) throw new Refusal("Case not found in this parlour.");
      const parlour = await parlourKind(tx, actor.tenantId);
      assertTrialPhone(parlour, referralPhone);
      const row = await tx.caseReview.create({
        data: {
          tenantId: actor.tenantId,
          caseId,
          body,
          referralName: referralName ? personName(parlour, referralName) : null,
          referralPhone,
          recordedByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "CREATE", "CaseReview", row.id, { caseId });
      return row;
    },
    async forCase(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "CaseReview", caseId);
      return tx.caseReview.findMany({
        where: { caseId },
        orderBy: { recordedAt: "desc" },
      });
    },
  };
}
