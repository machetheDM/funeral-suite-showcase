import { withTenant, type TenantClient } from "./tenant-context";
import type { Actor } from "./actor";
import type { AuditAction, Case, Member } from "@/generated/prisma/client";

/**
 * The data access layer: one chokepoint for everything tenant-scoped.
 *
 * ---------------------------------------------------------------------------
 * WHY A CHOKEPOINT, WHEN THE DATABASE ALREADY ENFORCES ISOLATION
 * ---------------------------------------------------------------------------
 *
 * Row-level security answers "can this request see that row". It cannot answer
 * "who looked at this family's file", because Postgres has no per-row SELECT
 * trigger and, even if it had, a trigger cannot record *why* a read was
 * legitimate. Only the caller knows that.
 *
 * So reads are recorded here, in application code, at the one place they all
 * pass through. Next 16's own authentication guide argues for the same shape
 * for a different reason: proxy.ts may be deployed to a CDN and cannot be
 * relied on for authorization, so the real checks belong close to the data.
 *
 * ---------------------------------------------------------------------------
 * WHAT IS AUDITED, AND WHAT IS NOT
 * ---------------------------------------------------------------------------
 *
 * Reads of the records that belong to a family — see AUDITED_ON_READ. Not
 * every query: an audit log that records a homepage count is one nobody can
 * read, and a trail nobody reads answers nothing.
 *
 * The entry is written in the same transaction as the work it describes. If
 * the work rolls back the entry goes with it, because a read that was undone
 * did not happen. The one thing this does not yet capture is a *denied*
 * attempt — an authorization refusal that throws would roll its own record
 * back. That needs a second connection and belongs with the role checks in
 * Phase 1; it is a known gap, not an oversight.
 */

/**
 * Entities whose reads are recorded. Adding a family-facing table in Phase 1
 * or 2 means adding it here and giving it an accessor below.
 */
export const AUDITED_ON_READ = ["Member", "Case", "AuditLog"] as const;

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

async function record(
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

export type Dal = {
  readonly actor: Actor;

  members: {
    /** Records the read whether or not the member exists. */
    byId(id: string): Promise<Member | null>;
    list(): Promise<Member[]>;
    create(input: { membershipNo: string; fullName: string }): Promise<Member>;
  };

  cases: {
    byId(id: string): Promise<Case | null>;
    list(): Promise<Case[]>;
  };

  /** Who looked at this record, and why. */
  auditTrail: {
    forEntity(entity: string, entityId: string): Promise<
      Array<{
        at: Date;
        actorEmail: string | null;
        action: AuditAction;
        purpose: string | null;
        route: string | null;
      }>
    >;
  };

  /**
   * The transaction, unwrapped.
   *
   * Named to be uncomfortable to type. Row-level security still applies — the
   * tenant boundary does not depend on this module — but nothing reached
   * through here is recorded, so a read of a family's records via `unaudited`
   * is invisible to the question this layer exists to answer. Use it for
   * tables with no audit obligation, and add an accessor above instead the
   * moment that stops being true.
   */
  unaudited: TenantClient;
};

function build(tx: TenantClient, actor: Actor, context: AccessContext): Dal {
  return {
    actor,
    unaudited: tx,

    members: {
      async byId(id) {
        const row = await tx.member.findUnique({ where: { id } });
        // Recorded even when nothing came back. "Who tried to open this
        // family's file" is as much a question as who succeeded, and a trail
        // that only records hits cannot answer it.
        await record(tx, actor, context, "READ", "Member", id, { found: row !== null });
        return row;
      },
      async list() {
        const rows = await tx.member.findMany({ orderBy: { fullName: "asc" } });
        // One entry with a count, not one per member. A list of four hundred
        // members must not produce four hundred rows nobody will ever read.
        await record(tx, actor, context, "READ", "Member", null, { count: rows.length });
        return rows;
      },
      async create(input) {
        const row = await tx.member.create({
          data: { tenantId: actor.tenantId, ...input },
        });
        await record(tx, actor, context, "CREATE", "Member", row.id);
        return row;
      },
    },

    cases: {
      async byId(id) {
        const row = await tx.case.findUnique({ where: { id } });
        await record(tx, actor, context, "READ", "Case", id, { found: row !== null });
        return row;
      },
      async list() {
        const rows = await tx.case.findMany({ orderBy: { openedAt: "desc" } });
        await record(tx, actor, context, "READ", "Case", null, { count: rows.length });
        return rows;
      },
    },

    auditTrail: {
      async forEntity(entity, entityId) {
        const rows = await tx.auditLog.findMany({
          where: { entity, entityId },
          orderBy: { at: "desc" },
          select: { at: true, actorEmail: true, action: true, purpose: true, route: true },
        });
        // Reading the trail is itself a read of something sensitive. Recorded
        // once, after the fact, so it does not appear in its own results.
        await record(tx, actor, context, "READ", "AuditLog", entityId, {
          about: entity,
          count: rows.length,
        });
        return rows;
      },
    },
  };
}

/**
 * Runs `fn` as `actor`, inside one transaction, with the tenant context open
 * and every audited access recorded.
 *
 * There is no tenant parameter. The tenant comes from `actor.tenantId` and
 * only from there, so no amount of user input can widen what a request sees.
 */
export async function withActor<T>(
  actor: Actor,
  context: AccessContext,
  fn: (dal: Dal) => Promise<T>,
): Promise<T> {
  if (!context.purpose?.trim()) {
    throw new Error(
      "withActor: every access needs a stated purpose. It is one short string, " +
        "and it is what makes the audit trail defensible rather than decorative.",
    );
  }

  return withTenant(actor.tenantId, (tx) => fn(build(tx, actor, context)));
}
