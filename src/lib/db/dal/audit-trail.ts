import type { AuditAction } from "@/generated/prisma/client";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";

/** Who looked at this record, and why. */
export type AuditTrailDal = {
  forEntity(entity: string, entityId: string): Promise<
    Array<{
      at: Date;
      actorEmail: string | null;
      /** Set when it was the member, on their own phone. */
      actorMemberId: string | null;
      action: AuditAction;
      purpose: string | null;
      route: string | null;
    }>
  >;
};

export function makeAuditTrailDal(tx: TenantClient, actor: Actor, context: AccessContext): AuditTrailDal {
  return {
    async forEntity(entity, entityId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "AuditLog", entityId);
      const rows = await tx.auditLog.findMany({
        where: { entity, entityId },
        orderBy: { at: "desc" },
        select: { at: true, actorEmail: true, actorMemberId: true, action: true, purpose: true, route: true },
      });
      // Reading the trail is itself a read of something sensitive. Recorded
      // once, after the fact, so it does not appear in its own results.
      await record(tx, actor, context, "READ", "AuditLog", entityId, {
        about: entity,
        count: rows.length,
      });
      return rows;
    },
  };
}
