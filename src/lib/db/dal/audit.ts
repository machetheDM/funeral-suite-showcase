import type { AuditAction, UserRole } from "@/generated/prisma/client";
import { areaOpen, isRoleArea, type RoleArea } from "@/lib/roles";
import type { Actor } from "../actor";
import { areaForGuard, type GuardedEntity } from "../areas";
import { AccessDeniedError, roleAllowed } from "../authorize";
import { withTenant, type TenantClient } from "../tenant-context";

/**
 * The audit chokepoint: which reads are recorded, how an access is written
 * to the trail, and how a refusal is kept when its transaction rolls back.
 * Every accessor in this folder records through here.
 */

/**
 * Entities whose reads are recorded. Adding a family-facing table means
 * adding it here and giving it an accessor below.
 */
export const AUDITED_ON_READ = [
  "Member",
  "Case",
  "Deceased",
  "Informant",
  "CollectionJob",
  "ServiceEvent",
  "CaseLine",
  "StockItem",
  "Document",
  "TenantBranding",
  "Plan",
  "Payment",
  "MortuaryStay",
  "Staff",
  "Vehicle",
  "AuditLog",
] as const;

export type AccessContext = {
  /**
   * Why this access was legitimate, in words a person could defend later:
   * "claim intake", "monthly statement run", "family enquiry by phone".
   *
   * Required, and required to be non-empty. POPIA asks for the purpose of
   * processing; a trail that cannot say why is hard to stand behind, and the
   * cost of demanding it is one short string per call site.
   */
  purpose: string;
  /** Where it happened — a route, a script name, a scheduled job. */
  route?: string;
};

type AuditMeta = Record<string, string | number | boolean | null>;

export async function record(
  tx: TenantClient,
  actor: Actor,
  context: AccessContext,
  action: AuditAction,
  entity: string,
  entityId: string | null,
  meta?: AuditMeta,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      tenantId: actor.tenantId,
      actorId: actor.userId,
      actorEmail: actor.email,
      action,
      entity,
      entityId,
      route: context.route ?? null,
      purpose: context.purpose,
      meta,
    },
  });
}

/**
 * Writes ACCESS_DENIED on a separate connection so a thrown refusal cannot
 * erase its own evidence. The request transaction is still open and will
 * roll back; this one commits alone.
 */
async function recordDenied(
  actor: Actor,
  context: AccessContext,
  entity: string,
  entityId: string | null,
  meta?: AuditMeta,
): Promise<void> {
  await withTenant(actor.tenantId, async (tx) => {
    await record(tx, actor, context, "ACCESS_DENIED", entity, entityId, meta);
  });
}

/**
 * The one door every read and write goes through. Two questions, both
 * asked here so neither can be forgotten by a caller:
 *
 *   1. Does the sign-in level allow it (owner, admin, staff, driver)?
 *   2. If the owner gave this person a role, does the role tick the area
 *      the record belongs to (src/lib/db/areas.ts)?
 *
 * A role only narrows: (2) is asked after (1) and can only refuse. Either
 * refusal is written to the trail as ACCESS_DENIED with the reason.
 *
 * `area` is for the few calls whose record is read on another area's page
 * as a name or a price (the staff list on a service day, the letterhead on
 * a paper): `null` asks only (1). Left out, the entity's own area is asked.
 */
export async function assertRole(
  actor: Actor,
  context: AccessContext,
  allowed: readonly UserRole[],
  entity: GuardedEntity,
  entityId: string | null = null,
  area?: RoleArea | null,
): Promise<void> {
  if (!roleAllowed(actor, allowed)) {
    await recordDenied(actor, context, entity, entityId, {
      role: actor.role,
      allowed: allowed.join(","),
    });
    throw new AccessDeniedError(
      `${actor.role} cannot access ${entity}. Authorization stays in the DAL.`,
    );
  }
  const needed = area === undefined ? areaForGuard(entity) : area;
  if (actor.role === "OWNER" || areaOpen(actor.areas, needed)) return;
  await recordDenied(actor, context, entity, entityId, {
    role: actor.role,
    area: needed,
    roleAreas: (actor.areas ?? []).join(","),
  });
  throw new AccessDeniedError(
    `This person's role does not open ${needed}. Authorization stays in the DAL.`,
  );
}

/**
 * The areas the person's role ticks, or null when they have no role (or
 * are the owner): then the level alone decides. Exported for requireActor,
 * which draws the menu from it.
 */
export async function roleAreasOf(tx: TenantClient, actor: Pick<Actor, "userId" | "role">): Promise<RoleArea[] | null> {
  if (actor.role === "OWNER") return null;
  const row = await tx.user.findUnique({
    where: { id: actor.userId },
    select: { parlourRole: { select: { areas: true } } },
  });
  // No row: there is no such sign-in, and requireActor has already refused
  // its session. The level decides, as it did before roles.
  if (!row?.parlourRole) return null;
  return row.parlourRole.areas.filter(isRoleArea);
}
