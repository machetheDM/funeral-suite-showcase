import type {
  AuditAction,
  ClaimStatus,
  DependantRelation,
  MemberRequestKind,
  MemberRequestStatus,
  MemberTerm,
  MessageKind,
  PaymentMethod,
  PlanTier,
  PremiumKind,
} from "@/generated/prisma/client";
import type { InfoHelpPage, InfoLetterhead, InfoSitePage } from "@/lib/assistant/parlour-info";
import { databaseRefusal } from "@/lib/refusal";
import { REQUESTS_SHOWN } from "@/lib/member-requests";
import { sortPlans } from "@/lib/plans";
import type { AccessContext } from "./dal";
import type { MemberPrincipal } from "./member";
import { withTenant, type TenantClient } from "./tenant-context";

/**
 * The member's own data layer: what a member's pages may read, and the only
 * way they reach the database.
 *
 * ---------------------------------------------------------------------------
 * WHY A SECOND DATA LAYER, AND NOT A ROLE CHECK IN THE FIRST
 * ---------------------------------------------------------------------------
 *
 * The staff layer runs as app_user, which sees the whole parlour. A member
 * page built on it would be one forgotten `where: { memberId }` away from
 * showing a family everybody else's cover. So this one runs as app_member,
 * whose policies bind every row to one member (migration 20261007120000).
 * A query here that names no member still sees one person's cover, and a
 * transaction that never said whose sees nobody's.
 *
 * It has no `unaudited` escape hatch and no way to write the book. The
 * database refuses both anyway; leaving them out means a page that tries
 * fails to compile rather than at runtime.
 *
 * ---------------------------------------------------------------------------
 * WHAT IS AUDITED
 * ---------------------------------------------------------------------------
 *
 * Every read, as the member, in the same transaction as the read. "Who
 * looked at this family's file" then answers "the member, on their own
 * phone" in its own column, never as a staff user. A by-id miss is recorded
 * too: a member's phone asking for a paper that is not theirs is the one
 * read worth finding later.
 *
 * A member's notification permission is not read here. app_member holds
 * nothing on it (src/lib/auth/member-push.ts). Nor is whether the family is
 * held for a funeral or a claim: that needs the funeral cases, which a
 * member's role cannot read at all (src/lib/auth/member-hold.ts).
 */

export type MemberCover = {
  member: {
    id: string;
    fullName: string;
    membershipNo: string;
    monthlyPremiumCents: number;
    coverStartedOn: Date | null;
    createdAt: Date;
  };
  /**
   * The plan they are on, as the parlour listed it. Their own premium is
   * member.monthlyPremiumCents, which can differ from the plan's: the
   * plan's listed premium is not shown beside it, so the phone never shows
   * two amounts for one month.
   */
  plan: { name: string; tier: PlanTier; coverAmountCents: number | null; benefits: string[] } | null;
  /** The people still on the cover. */
  dependants: { id: string; fullName: string; relation: DependantRelation }[];
  /** Changes to the premium, in the order recorded: what each past month owed. */
  premiumChanges: { fromPeriod: string; previousCents: number }[];
  /** Newest first, by when each was recorded. */
  premiums: {
    kind: PremiumKind;
    amountCents: number;
    period: string;
    method: PaymentMethod;
    createdAt: Date;
  }[];
  certificates: { id: string; issuedAt: Date; revokedAt: Date | null }[];
  statements: { id: string; period: string; issuedAt: Date }[];
  /**
   * Newest first. Only the columns a member's role may read of a claim
   * (migration 20261008150000): never why it was decided, who decided it,
   * the parlour's own deadline or the funeral case.
   */
  claims: { id: string; openedAt: Date; status: ClaimStatus; decidedAt: Date | null }[];
  /** The parlour's own name and number. Null until the parlour sets a letterhead. */
  letterhead: { legalName: string; phone: string; address: string } | null;
  /** What the parlour calls the person a policy is in the name of. MEMBER until it chooses. */
  memberTerm: MemberTerm;
  /** How many messages the parlour placed in their app, and when the newest was. */
  messages: { count: number; newestAt: Date | null };
};

/**
 * The plans the parlour offers now, in its listing order, the same for
 * every member. `ownPlanId` is only for deciding whether the list says
 * anything the member's own plan card does not; the page does not mark it.
 */
export type MemberPlanList = {
  plans: {
    id: string;
    name: string;
    tier: PlanTier;
    monthlyPremiumCents: number;
    coverAmountCents: number | null;
    benefits: string[];
  }[];
  ownPlanId: string | null;
  letterhead: { legalName: string; phone: string } | null;
};

/**
 * What the parlour placed in the member's app, newest first, word for word
 * as it was placed. `refundedAfter` is worked out when it is read, from the
 * premiums: the receipt itself is never changed, so a refund recorded later
 * is said underneath it rather than written into it.
 */
export type MemberInbox = {
  items: {
    id: string;
    kind: MessageKind;
    period: string;
    body: string;
    placedAt: Date;
    refundedAfter: boolean;
    /** A missed-month reminder whose month has a payment recorded since it was placed. */
    paidAfter: boolean;
  }[];
  letterhead: { legalName: string; phone: string; address: string } | null;
};

/**
 * What the member asked the office for from this app, newest first, and the
 * people now on their cover, to choose from when asking for somebody to come
 * off it. Who at the office handled a request is the office's to read: the
 * member is told it was done, or closed, and when.
 */
export type MemberRequests = {
  requests: {
    id: string;
    kind: MemberRequestKind;
    phone: string | null;
    fullName: string | null;
    relation: DependantRelation | null;
    /** The person a removal names, as recorded, whether or not they have since come off. */
    dependantName: string | null;
    askedAt: Date;
    status: MemberRequestStatus;
    handledAt: Date | null;
  }[];
  dependants: { id: string; fullName: string; relation: DependantRelation }[];
  letterhead: { legalName: string; phone: string } | null;
};

export type MemberCertificate = {
  id: string;
  token: string;
  snapshot: unknown;
  issuedAt: Date;
  revokedAt: Date | null;
};

export type MemberStatementPaper = {
  id: string;
  period: string;
  snapshot: unknown;
  issuedAt: Date;
};

export type MemberDal = {
  readonly member: MemberPrincipal;
  /** Everything the cover page shows, in one read and one audit entry. */
  cover(): Promise<MemberCover | null>;
  /** The member's messages, the latest fifty. */
  inbox(): Promise<MemberInbox>;
  /**
   * The plans the parlour offers now. Ask whether the family is held first
   * (otherPlansFor in src/lib/auth/member-hold.ts does): this answers the
   * same for a family in the middle of a funeral.
   */
  plans(): Promise<MemberPlanList>;
  /** What the member asked the office for, the latest twenty, and the people on their cover. */
  requests(): Promise<MemberRequests>;
  certificate(id: string): Promise<MemberCertificate | null>;
  statement(id: string): Promise<MemberStatementPaper | null>;
  /**
   * The parlour's own information for the member's assistant: its
   * letterhead, its website's words and the help pages its owner wrote.
   * About the parlour, the same for every member, and nothing about anybody
   * (src/lib/assistant/parlour-info.ts).
   */
  parlourInfo(): Promise<MemberParlourInfo>;
};

export type MemberParlourInfo = {
  letterhead: InfoLetterhead | null;
  site: InfoSitePage | null;
  help: InfoHelpPage[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type AuditMeta = Record<string, string | number | boolean | null>;

async function recordAsMember(
  tx: TenantClient,
  member: MemberPrincipal,
  context: AccessContext,
  action: AuditAction,
  entity: string,
  entityId: string | null,
  meta?: AuditMeta,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      tenantId: member.tenantId,
      actorMemberId: member.memberId,
      action,
      entity,
      entityId,
      route: context.route ?? null,
      purpose: context.purpose,
      meta,
    },
  });
}

function build(tx: TenantClient, member: MemberPrincipal, context: AccessContext): MemberDal {
  return {
    member,

    async cover() {
      // No `where: { id }` would be needed: the policies show one member.
      // It is here anyway so the query says what it means.
      const row = await tx.member.findUnique({
        where: { id: member.memberId },
        select: {
          id: true,
          fullName: true,
          membershipNo: true,
          monthlyPremiumCents: true,
          coverStartedOn: true,
          createdAt: true,
          plan: { select: { name: true, tier: true, coverAmountCents: true, benefits: true } },
          dependants: {
            where: { removedAt: null },
            orderBy: { fullName: "asc" },
            select: { id: true, fullName: true, relation: true },
          },
          premiumChanges: {
            orderBy: { recordedAt: "asc" },
            select: { fromPeriod: true, previousCents: true },
          },
          premiums: {
            orderBy: { createdAt: "desc" },
            select: { kind: true, amountCents: true, period: true, method: true, createdAt: true },
          },
          certificates: {
            orderBy: { issuedAt: "desc" },
            select: { id: true, issuedAt: true, revokedAt: true },
          },
          statements: {
            orderBy: [{ period: "desc" }, { issuedAt: "desc" }],
            select: { id: true, period: true, issuedAt: true },
          },
          // These four and nothing more: the database grants the member's
          // role six columns of a claim, and asking for a seventh fails the
          // whole page rather than showing less.
          claims: {
            orderBy: [{ openedAt: "desc" }, { id: "asc" }],
            select: { id: true, openedAt: true, status: true, decidedAt: true },
          },
        },
      });
      // A count and a time, not the messages: the cover page only says
      // there are some. Reading them is the inbox's own entry.
      const messages = await tx.memberInboxItem.aggregate({
        where: { memberId: member.memberId },
        _count: { _all: true },
        _max: { placedAt: true },
      });
      await recordAsMember(tx, member, context, "READ", "Member", member.memberId, {
        found: row !== null,
        messages: messages._count._all,
        claims: row?.claims.length ?? 0,
      });
      if (!row) return null;
      const branding = await tx.tenantBranding.findUnique({
        where: { tenantId: member.tenantId },
        select: { legalName: true, phone: true, address: true, memberTerm: true },
      });
      const { plan, dependants, premiumChanges, premiums, certificates, statements, claims, ...self } = row;
      return {
        member: self,
        plan,
        dependants,
        premiumChanges,
        premiums,
        certificates,
        statements,
        claims,
        letterhead: branding
          ? { legalName: branding.legalName, phone: branding.phone, address: branding.address }
          : null,
        memberTerm: branding?.memberTerm ?? "MEMBER",
        messages: { count: messages._count._all, newestAt: messages._max.placedAt },
      };
    },

    async plans() {
      // The parlour's, not the member's: the policy on Plan shows the whole
      // parlour's list to every member in it, and no other parlour's.
      const plans = await tx.plan.findMany({
        where: { retiredAt: null },
        select: {
          id: true,
          name: true,
          tier: true,
          monthlyPremiumCents: true,
          coverAmountCents: true,
          benefits: true,
        },
      });
      const self = await tx.member.findUnique({ where: { id: member.memberId }, select: { planId: true } });
      const letterhead = await tx.tenantBranding.findUnique({
        where: { tenantId: member.tenantId },
        select: { legalName: true, phone: true },
      });
      await recordAsMember(tx, member, context, "READ", "Plan", null, { count: plans.length });
      return { plans: sortPlans(plans), ownPlanId: self?.planId ?? null, letterhead };
    },

    async parlourInfo() {
      // Tenant-wide reads, like plans(): the policies on these three tables
      // show the parlour's own rows to every member in it, and no other
      // parlour's (migration 20261117120000).
      const letterhead = await tx.tenantBranding.findUnique({
        where: { tenantId: member.tenantId },
        select: { legalName: true, phone: true, address: true, email: true, waitingPeriodDays: true },
      });
      const site = await tx.parlourSitePage.findUnique({
        where: { tenantId: member.tenantId },
        select: { about: true, services: true, hours: true, languages: true, answersDayAndNight: true },
      });
      const help = await tx.parlourHelpPage.findMany({
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, title: true, body: true },
      });
      await recordAsMember(tx, member, context, "READ", "ParlourHelpPage", null, { pages: help.length });
      return { letterhead, site, help };
    },

    async inbox() {
      const items = await tx.memberInboxItem.findMany({
        where: { memberId: member.memberId },
        orderBy: { placedAt: "desc" },
        take: 50,
        select: { id: true, kind: true, period: true, body: true, placedAt: true },
      });
      const periods = [...new Set(items.map((item) => item.period))];
      const later =
        periods.length === 0
          ? []
          : await tx.premiumEvent.findMany({
              where: { memberId: member.memberId, kind: { in: ["REFUNDED", "RECEIVED"] }, period: { in: periods } },
              select: { kind: true, period: true, createdAt: true },
            });
      const after = (kind: "REFUNDED" | "RECEIVED", item: { period: string; placedAt: Date }) =>
        later.some(
          (event) =>
            event.kind === kind && event.period === item.period && event.createdAt.getTime() > item.placedAt.getTime(),
        );
      const letterhead = await tx.tenantBranding.findUnique({
        where: { tenantId: member.tenantId },
        select: { legalName: true, phone: true, address: true },
      });
      await recordAsMember(tx, member, context, "READ", "MemberInboxItem", null, { count: items.length });
      return {
        items: items.map((item) => ({
          ...item,
          // Only a refund recorded after the receipt was placed: the
          // receipt said what was true when it was written, and stays so.
          refundedAfter: item.kind === "PREMIUM_RECEIVED" && after("REFUNDED", item),
          // And under a missed-month reminder, a payment for that month
          // recorded since: the reminder stays as it was placed, and the
          // member is not left reading it as still true.
          paidAfter: item.kind === "MISSED_PREMIUM" && after("RECEIVED", item),
        })),
        letterhead,
      };
    },

    async requests() {
      // handledByUserId is not asked for: a staff member's name is the
      // office's, and the member's role cannot read User to turn it into one.
      const rows = await tx.memberRequest.findMany({
        where: { memberId: member.memberId },
        orderBy: [{ askedAt: "desc" }, { id: "asc" }],
        take: REQUESTS_SHOWN,
        select: {
          id: true,
          kind: true,
          phone: true,
          fullName: true,
          relation: true,
          askedAt: true,
          status: true,
          handledAt: true,
          dependant: { select: { fullName: true } },
        },
      });
      const dependants = await tx.dependant.findMany({
        where: { memberId: member.memberId, removedAt: null },
        orderBy: { fullName: "asc" },
        select: { id: true, fullName: true, relation: true },
      });
      const letterhead = await tx.tenantBranding.findUnique({
        where: { tenantId: member.tenantId },
        select: { legalName: true, phone: true },
      });
      await recordAsMember(tx, member, context, "READ", "MemberRequest", null, { count: rows.length });
      return {
        requests: rows.map(({ dependant, ...row }) => ({ ...row, dependantName: dependant?.fullName ?? null })),
        dependants,
        letterhead,
      };
    },

    // By id, and deliberately not by member: the policies decide whose it
    // is. member-isolation.test.ts asks for another member's paper this way
    // and expects nothing, which only the database can make true.
    async certificate(id) {
      const row = UUID.test(id)
        ? await tx.certificate.findUnique({
            where: { id },
            select: { id: true, token: true, snapshot: true, issuedAt: true, revokedAt: true },
          })
        : null;
      await recordAsMember(tx, member, context, "READ", "Certificate", UUID.test(id) ? id : null, {
        found: row !== null,
      });
      return row;
    },

    async statement(id) {
      const row = UUID.test(id)
        ? await tx.memberStatement.findUnique({
            where: { id },
            select: { id: true, period: true, snapshot: true, issuedAt: true },
          })
        : null;
      await recordAsMember(tx, member, context, "READ", "MemberStatement", UUID.test(id) ? id : null, {
        found: row !== null,
      });
      return row;
    },
  };
}

/**
 * Runs `fn` as the member, inside one transaction, as app_member.
 *
 * Both the role and the member id are transaction-local, like the tenant id
 * (tenant-context.ts says why): the pooled connection is app_user again,
 * naming nobody, the moment this commits or rolls back.
 */
export async function withMember<T>(
  member: MemberPrincipal,
  context: AccessContext,
  fn: (dal: MemberDal) => Promise<T>,
): Promise<T> {
  if (!context.purpose?.trim()) {
    throw new Error("withMember: every access needs a stated purpose, as withActor's does.");
  }
  if (!UUID.test(member.memberId)) {
    throw new Error(`withMember: ${JSON.stringify(member.memberId)} is not a member id.`);
  }

  try {
    return await withTenant(member.tenantId, async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.member_id', ${member.memberId}, true)`;
      await tx.$executeRaw`SET LOCAL ROLE app_member`;
      return fn(build(tx, member, context));
    });
  } catch (error) {
    // As withActor: a guard's sentence leaves as a Refusal (refusal.ts).
    throw databaseRefusal(error) ?? error;
  }
}
