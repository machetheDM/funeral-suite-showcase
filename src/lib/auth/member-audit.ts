import type { AuditAction } from "@/generated/prisma/client";
import { withTenant, type TenantClient } from "@/lib/db/tenant-context";

/**
 * The trail of what was done for a member by the code that acts for them as
 * app_user: sign-in and enrolment (member-login.ts), their phone's
 * notifications (member-push.ts) and whether their family is held for a
 * funeral or a claim (member-hold.ts). Each row names the member, not a member of
 * staff, so "who looked at this family's file" includes the family.
 */

export type MemberAudit = {
  action: AuditAction;
  entity: string;
  entityId: string | null;
  meta?: Record<string, string | number | boolean | null>;
};

export async function recordForMember(
  tx: TenantClient,
  tenantId: string,
  memberId: string,
  context: { purpose: string; route: string },
  entry: MemberAudit,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      tenantId,
      actorMemberId: memberId,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId,
      route: context.route,
      purpose: context.purpose,
      meta: entry.meta,
    },
  });
}

/**
 * In its own transaction, committed whatever happens next. Written inside
 * the transaction that then throws, the refusal would roll its own evidence
 * back (dal/audit.ts, recordDenied, says the same for staff).
 */
export async function recordRefusal(
  tenantId: string,
  memberId: string,
  context: { purpose: string; route: string },
  entry: MemberAudit,
): Promise<void> {
  await withTenant(tenantId, (tx) => recordForMember(tx, tenantId, memberId, context, entry));
}
