import type { PremiumEvent } from "@/generated/prisma/client";
import { monthsForPayment, type MatchCase, type MatchMember, type MonthShare } from "@/lib/bank-statement";
import { parlourDayOf } from "@/lib/parlour-time";
import type { Actor } from "../actor";
import { AccessDeniedError, BOOK_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PREMIUM_STEPS, writeReceiptMessage } from "./shared";

/**
 * The parlour's bank statement against the book. Matching is in
 * src/lib/bank-statement.ts and decides nothing; these read the book for
 * it and write only the lines a person ticked.
 */
export type StatementsDal = {
  /** Whether the page is open to this role, and whether a made-up statement may be offered. Not audited: the parlour's own row. */
  open(): Promise<{ demoParlour: boolean }>;
  book(fingerprints: readonly string[]): Promise<StatementBook>;
  /**
   * Records each ticked line as premiums for the months it covers, oldest
   * still open first, in the person's name. A line recorded from a
   * statement before, or that a person ticked twice, is skipped and said.
   */
  record(entries: readonly StatementEntry[]): Promise<StatementRecorded>;
  /** The facts a made-up statement is written from. Refused in a live parlour. */
  sampleFacts(): Promise<StatementSampleFacts>;
};

/**
 * The book as a bank statement is matched against it
 * (src/lib/bank-statement.ts): every member with their premiums, the case
 * files not closed, and which of the statement's lines were recorded from
 * a statement before.
 */
export type StatementBook = {
  members: MatchMember[];
  cases: MatchCase[];
  /** Of the fingerprints asked about, the ones already recorded. */
  recorded: string[];
  /** Not a live parlour, so the page may offer a made-up statement to try. */
  demoParlour: boolean;
};

/** One line of a statement that a person ticked, to be recorded. */
export type StatementEntry = {
  fingerprint: string;
  /** "YYYY-MM-DD", as the bank dated it. */
  day: string;
  amountCents: number;
  /** The member suggested or chosen, or, for a line nobody was found for, the membership number a person typed. */
  member: { id: string } | { membershipNo: string };
};

export type StatementRecorded = {
  /** What was written, a line at a time, in the statement's order. */
  recorded: { fingerprint: string; memberId: string; membershipNo: string; fullName: string; months: MonthShare[] }[];
  premiums: PremiumEvent[];
  /** Lines not written, each with the reason in a sentence. */
  skipped: { fingerprint: string; reason: string }[];
};

/**
 * What the demo's made-up statement is written from: the book, who has a
 * claim open or is the informant on a funeral being arranged (both left
 * out of it, so the story the demo tells about them is not changed), and
 * the case files not closed.
 */
export type StatementSampleFacts = {
  parlourName: string;
  members: (MatchMember & { leftOut: boolean })[];
  cases: (MatchCase & { closed: boolean })[];
};

/**
 * Every member, or the ones named, as a statement is matched against them:
 * premiums with the day each was recorded and whether it came from a
 * statement, so a hand-recorded copy of a line can be told from one this
 * page wrote. Read inside an audited accessor; it records nothing itself.
 */
async function statementMembers(tx: TenantClient, ids?: readonly string[]): Promise<MatchMember[]> {
  const rows = await tx.member.findMany({
    where: ids ? { id: { in: [...ids] } } : undefined,
    orderBy: { membershipNo: "asc" },
    select: {
      id: true,
      membershipNo: true,
      fullName: true,
      monthlyPremiumCents: true,
      createdAt: true,
      premiumChanges: PREMIUM_STEPS,
      premiums: { select: { id: true, kind: true, amountCents: true, period: true, method: true, createdAt: true } },
    },
  });
  // Which recent premiums a statement wrote. Ninety days is three
  // statements back, further than a hand-recorded copy is looked for.
  const since = new Date(Date.now() - 90 * 86_400_000);
  const recentIds = rows.flatMap((row) => row.premiums.filter((premium) => premium.createdAt >= since).map((premium) => premium.id));
  const fromStatement = new Set<string>();
  if (recentIds.length > 0) {
    const audited = await tx.$queryRaw<{ entityId: string }[]>`
      SELECT "entityId"::text AS "entityId" FROM "AuditLog"
      WHERE "entity" = 'PremiumEvent' AND "action" = 'CREATE'
        AND "entityId" = ANY(${recentIds}::uuid[]) AND ("meta"->>'statementLine') IS NOT NULL`;
    for (const row of audited) fromStatement.add(row.entityId);
  }
  return rows.map((row) => ({
    id: row.id,
    membershipNo: row.membershipNo,
    fullName: row.fullName,
    monthlyPremiumCents: row.monthlyPremiumCents,
    joinedPeriod: parlourDayOf(row.createdAt).slice(0, 7),
    premiumChanges: row.premiumChanges,
    premiums: row.premiums.map((premium) => ({
      kind: premium.kind,
      amountCents: premium.amountCents,
      period: premium.period,
      method: premium.method,
      recordedOn: parlourDayOf(premium.createdAt),
      fromStatement: fromStatement.has(premium.id),
    })),
  }));
}

/** Of these statement-line fingerprints, the ones a premium was recorded from. */
async function statementLinesRecorded(tx: TenantClient, fingerprints: readonly string[]): Promise<Set<string>> {
  if (fingerprints.length === 0) return new Set();
  const rows = await tx.$queryRaw<{ line: string }[]>`
    SELECT DISTINCT "meta"->>'statementLine' AS "line" FROM "AuditLog"
    WHERE "entity" = 'PremiumEvent' AND "action" = 'CREATE'
      AND "meta"->>'statementLine' = ANY(${[...fingerprints]}::text[])`;
  return new Set(rows.map((row) => row.line));
}

export function makeStatementsDal(tx: TenantClient, actor: Actor, context: AccessContext): StatementsDal {
  return {
    async open() {
      await assertRole(actor, context, BOOK_ROLES, "Member");
      const tenant = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { kind: true } });
      return { demoParlour: tenant?.kind !== "LIVE" };
    },
    async book(fingerprints) {
      await assertRole(actor, context, BOOK_ROLES, "Member");
      const members = await statementMembers(tx);
      const cases = await tx.case.findMany({
        where: { status: { not: "CLOSED" } },
        select: { id: true, reference: true, deceased: { select: { fullName: true } } },
      });
      const recorded = await statementLinesRecorded(tx, fingerprints);
      const tenant = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { kind: true } });
      // One entry for the match, as for one look at the book: the whole
      // book is read to find who paid.
      await record(tx, actor, context, "READ", "Member", null, {
        count: members.length,
        book: true,
        for: "bank statement",
        lines: fingerprints.length,
      });
      return {
        members,
        cases: cases.map((kase) => ({ id: kase.id, reference: kase.reference, deceasedName: kase.deceased?.fullName ?? null })),
        recorded: [...recorded],
        demoParlour: tenant?.kind !== "LIVE",
      };
    },
    async record(entries) {
      await assertRole(actor, context, BOOK_ROLES, "PremiumEvent");
      const fingerprints = entries.map((entry) => entry.fingerprint);
      // Checked again at the moment of writing, not trusted from the
      // preview: another person may have recorded the same statement since.
      const already = await statementLinesRecorded(tx, fingerprints);
      // A typed membership number is looked up as typed, ignoring case
      // and spaces: "m-0008 " is M-0008. Nothing is matched on a name here.
      const typed = entries.flatMap((entry) => ("membershipNo" in entry.member ? [entry.member.membershipNo.trim()] : []));
      const numbered = typed.length
        ? await tx.member.findMany({
            where: { OR: typed.map((membershipNo) => ({ membershipNo: { equals: membershipNo, mode: "insensitive" as const } })) },
            select: { id: true, membershipNo: true },
          })
        : [];
      const idFor = (entry: StatementEntry) =>
        "id" in entry.member
          ? entry.member.id
          : numbered.find((row) => row.membershipNo.toLowerCase() === (entry.member as { membershipNo: string }).membershipNo.trim().toLowerCase())?.id;
      const ids = [...new Set(entries.map(idFor).filter((id): id is string => Boolean(id)))];
      const members = new Map((await statementMembers(tx, ids)).map((member) => [member.id, member]));
      const allotted = new Map<string, MonthShare[]>();
      const seen = new Set<string>();
      const out: StatementRecorded = { recorded: [], premiums: [], skipped: [] };
      const ordered = [...entries].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
      for (const entry of ordered) {
        if (already.has(entry.fingerprint) || seen.has(entry.fingerprint)) {
          out.skipped.push({ fingerprint: entry.fingerprint, reason: "It was recorded from a statement already." });
          continue;
        }
        const memberId = idFor(entry);
        const member = memberId ? members.get(memberId) : undefined;
        if (!member) {
          out.skipped.push({
            fingerprint: entry.fingerprint,
            reason:
              "membershipNo" in entry.member
                ? `No member on this parlour's book has the number ${entry.member.membershipNo.trim()}.`
                : "That member is not on this parlour's book.",
          });
          continue;
        }
        if (!Number.isInteger(entry.amountCents) || entry.amountCents <= 0) {
          out.skipped.push({ fingerprint: entry.fingerprint, reason: "The amount is not money in." });
          continue;
        }
        if (member.monthlyPremiumCents <= 0) {
          out.skipped.push({
            fingerprint: entry.fingerprint,
            reason: `${member.fullName} has no premium set. Put them on a plan on their page first.`,
          });
          continue;
        }
        seen.add(entry.fingerprint);
        const extra = allotted.get(member.id) ?? [];
        const { months } = monthsForPayment(member, entry.amountCents, entry.day, extra);
        allotted.set(member.id, [...extra, ...months]);
        for (const share of months) {
          const row = await tx.premiumEvent.create({
            data: {
              tenantId: actor.tenantId,
              memberId: member.id,
              kind: "RECEIVED",
              amountCents: share.cents,
              period: share.period,
              method: "EFT",
              recordedByUserId: actor.userId,
            },
          });
          // The line's fingerprint, never its words: it is how a later
          // statement knows this line is on the book already.
          await record(tx, actor, context, "CREATE", "PremiumEvent", row.id, {
            period: share.period,
            kind: "RECEIVED",
            statementLine: entry.fingerprint,
            paidOn: entry.day,
          });
          await writeReceiptMessage(tx, actor, context, row, member.fullName);
          out.premiums.push(row);
        }
        out.recorded.push({
          fingerprint: entry.fingerprint,
          memberId: member.id,
          membershipNo: member.membershipNo,
          fullName: member.fullName,
          months,
        });
      }
      return out;
    },
    async sampleFacts() {
      await assertRole(actor, context, BOOK_ROLES, "Member");
      const tenant = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { kind: true, name: true } });
      // Made-up money is never written for a real parlour's book, even as
      // a file to download: a live parlour has its own statement.
      if (!tenant || tenant.kind === "LIVE") throw new AccessDeniedError("A made-up statement is for a demonstration parlour only.");
      const members = await statementMembers(tx);
      const [claims, informants, cases] = await Promise.all([
        tx.claim.findMany({ where: { status: "OPEN" }, select: { memberId: true } }),
        tx.informant.findMany({ where: { memberId: { not: null }, case: { status: { not: "CLOSED" } } }, select: { memberId: true } }),
        tx.case.findMany({
          orderBy: { openedAt: "asc" },
          select: { id: true, reference: true, status: true, deceased: { select: { fullName: true } } },
        }),
      ]);
      const leftOut = new Set([...claims.map((claim) => claim.memberId), ...informants.map((row) => row.memberId as string)]);
      await record(tx, actor, context, "READ", "Member", null, { count: members.length, book: true, for: "made-up statement" });
      return {
        parlourName: tenant.name,
        members: members.map((member) => ({ ...member, leftOut: leftOut.has(member.id) })),
        cases: cases.map((kase) => ({
          id: kase.id,
          reference: kase.reference,
          deceasedName: kase.deceased?.fullName ?? null,
          closed: kase.status === "CLOSED",
        })),
      };
    },
  };
}
