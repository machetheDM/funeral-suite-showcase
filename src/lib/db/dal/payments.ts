import type { Payment } from "@/generated/prisma/client";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";

export type PaymentsDal = {
  /** Events on a case, oldest first. Outstanding is derived, not listed. */
  listForCase(caseId: string): Promise<Payment[]>;
};

export function makePaymentsDal(tx: TenantClient, actor: Actor, context: AccessContext): PaymentsDal {
  return {
    async listForCase(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Payment", caseId);
      const rows = await tx.payment.findMany({
        where: { caseId },
        orderBy: [{ receivedAt: "asc" }, { createdAt: "asc" }],
      });
      await record(tx, actor, context, "READ", "Payment", null, {
        caseId,
        count: rows.length,
      });
      return rows;
    },
  };
}
