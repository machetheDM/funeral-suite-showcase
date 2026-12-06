import type { UserRole } from "@/generated/prisma/client";
import { doorSuggestion, type DoorSuggestion } from "@/lib/field-cash";
import { parlourDayOf } from "@/lib/parlour-time";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { BOOK_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PREMIUM_STEPS, UUID_SHAPE, loadMessageSetup } from "./shared";

/**
 * Cash collected at members' doors (src/lib/field-cash.ts says why).
 *
 * Recording the premium itself is dal.members.recordPremium with
 * `inField: true`: a premium at a door is a premium, with the same receipt,
 * the same standing and the same SMS. What is here is the rest: finding the
 * member at the door, the receipt screen, the collector's own day, and the
 * office counting the cash in.
 */

/** Counting cash in is a manager's or the owner's, and never the collector's own (the database refuses that too). */
export const COUNT_IN_ROLES: readonly UserRole[] = ["OWNER", "ADMIN"];

export type DoorMember = {
  id: string;
  fullName: string;
  membershipNo: string;
  monthlyPremiumCents: number;
  suggestion: DoorSuggestion | null;
};

export type DoorReceipt = {
  premiumEventId: string;
  receiptNo: number | null;
  parlourName: string;
  memberId: string;
  fullName: string;
  membershipNo: string;
  period: string;
  amountCents: number;
  recordedAt: Date;
  collectorName: string | null;
  inField: boolean;
  handedIn: boolean;
  /** The SMS receipt, if one was written: to whom (last digits only) and where it stands. */
  sms: { demonstration: boolean; toLastDigits: string | null; status: string; reason: string | null } | null;
};

export type FieldCashLine = {
  premiumEventId: string;
  receiptNo: number | null;
  fullName: string;
  membershipNo: string;
  period: string;
  amountCents: number;
  recordedAt: Date;
};

export type CollectorWaiting = {
  collectorUserId: string;
  collectorName: string;
  lines: FieldCashLine[];
  totalCents: number;
};

export type HandInRow = {
  id: string;
  collectorName: string;
  confirmedByName: string;
  confirmedAt: Date;
  premiumCount: number;
  expectedCents: number;
  countedCents: number;
  note: string | null;
};

export type FieldCashDal = {
  /**
   * Members matching what a collector typed at the door: the membership
   * number exactly, or part of the name. At most eight, each with the month
   * it most likely pays and what that month still owes.
   */
  findAtDoor(query: string): Promise<DoorMember[]>;
  /** One premium as its receipt: what the member is shown on the collector's screen. */
  receipt(premiumEventId: string): Promise<DoorReceipt | null>;
  /** The signed-in collector's own field cash not yet counted in, oldest first. */
  myUncounted(): Promise<{ lines: FieldCashLine[]; totalCents: number }>;
  /** Every collector's field cash not yet counted in, for the office. */
  waiting(): Promise<CollectorWaiting[]>;
  /**
   * Somebody other than the collector counts the cash in: the premiums it
   * covers, and what was counted. A difference needs a note. The premiums
   * must be exactly the ones still on the collector's name now, so a
   * premium recorded at a door after the office opened the page is not
   * counted in unseen.
   */
  countIn(input: {
    collectorUserId: string;
    premiumIds: readonly string[];
    countedCents: number;
    note: string | null;
  }): Promise<{ handInId: string }>;
  /** The last hand-ins, newest first. */
  recentHandIns(): Promise<HandInRow[]>;
};

const FIELD_LINE_SELECT = {
  id: true,
  receiptNo: true,
  period: true,
  amountCents: true,
  createdAt: true,
  member: { select: { fullName: true, membershipNo: true } },
} as const;

function toLine(row: {
  id: string;
  receiptNo: number | null;
  period: string;
  amountCents: number;
  createdAt: Date;
  member: { fullName: string; membershipNo: string };
}): FieldCashLine {
  return {
    premiumEventId: row.id,
    receiptNo: row.receiptNo,
    fullName: row.member.fullName,
    membershipNo: row.member.membershipNo,
    period: row.period,
    amountCents: row.amountCents,
    recordedAt: row.createdAt,
  };
}

export function makeFieldCashDal(tx: TenantClient, actor: Actor, context: AccessContext): FieldCashDal {
  return {
    async findAtDoor(query) {
      await assertRole(actor, context, BOOK_ROLES, "Member");
      const text = query.replace(/\s+/g, " ").trim();
      if (text.length < 2) return [];
      const members = await tx.member.findMany({
        where: {
          OR: [
            { membershipNo: { equals: text, mode: "insensitive" } },
            { fullName: { contains: text, mode: "insensitive" } },
          ],
        },
        orderBy: { fullName: "asc" },
        take: 8,
        include: {
          premiumChanges: PREMIUM_STEPS,
          premiums: { select: { kind: true, amountCents: true, period: true } },
        },
      });
      await record(tx, actor, context, "READ", "Member", null, { count: members.length, atDoor: true });
      const currentPeriod = parlourDayOf(new Date()).slice(0, 7);
      return members.map((member) => ({
        id: member.id,
        fullName: member.fullName,
        membershipNo: member.membershipNo,
        monthlyPremiumCents: member.monthlyPremiumCents,
        suggestion: doorSuggestion({
          currentPeriod,
          joinedPeriod: parlourDayOf(member.coverStartedOn ?? member.createdAt).slice(0, 7),
          monthlyPremiumCents: member.monthlyPremiumCents,
          premiumChanges: member.premiumChanges,
          events: member.premiums,
        }),
      }));
    },
    async receipt(premiumEventId) {
      if (!UUID_SHAPE.test(premiumEventId)) return null;
      await assertRole(actor, context, BOOK_ROLES, "PremiumEvent", premiumEventId);
      const row = await tx.premiumEvent.findUnique({
        where: { id: premiumEventId },
        include: {
          member: { select: { fullName: true, membershipNo: true } },
          recordedBy: { select: { name: true } },
          messages: {
            where: { channel: "SMS" },
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { demonstration: true, toPhone: true, status: true, reason: true },
          },
        },
      });
      if (!row || row.kind !== "RECEIVED") return null;
      const setup = await loadMessageSetup(tx, actor);
      await record(tx, actor, context, "READ", "PremiumEvent", row.id, { receipt: true });
      const sms = row.messages[0] ?? null;
      return {
        premiumEventId: row.id,
        receiptNo: row.receiptNo,
        parlourName: setup.parlourName,
        memberId: row.memberId,
        fullName: row.member.fullName,
        membershipNo: row.member.membershipNo,
        period: row.period,
        amountCents: row.amountCents,
        recordedAt: row.createdAt,
        collectorName: row.recordedBy?.name ?? null,
        inField: row.collectedInField,
        handedIn: row.handInId !== null,
        sms: sms
          ? {
              demonstration: sms.demonstration,
              // The collector is standing at somebody's door with this
              // screen turned round. Four digits say which phone; the
              // whole number is the member's own business.
              toLastDigits: sms.toPhone ? sms.toPhone.slice(-4) : null,
              status: sms.status,
              reason: sms.reason,
            }
          : null,
      };
    },
    async myUncounted() {
      await assertRole(actor, context, BOOK_ROLES, "PremiumEvent");
      const rows = await tx.premiumEvent.findMany({
        where: { collectedInField: true, handInId: null, recordedByUserId: actor.userId },
        orderBy: { createdAt: "asc" },
        select: FIELD_LINE_SELECT,
      });
      await record(tx, actor, context, "READ", "PremiumEvent", null, { count: rows.length, myFieldCash: true });
      const lines = rows.map(toLine);
      return { lines, totalCents: lines.reduce((sum, line) => sum + line.amountCents, 0) };
    },
    async waiting() {
      await assertRole(actor, context, COUNT_IN_ROLES, "CashHandIn");
      const rows = await tx.premiumEvent.findMany({
        where: { collectedInField: true, handInId: null },
        orderBy: { createdAt: "asc" },
        select: { ...FIELD_LINE_SELECT, recordedByUserId: true, recordedBy: { select: { name: true } } },
      });
      await record(tx, actor, context, "READ", "PremiumEvent", null, { count: rows.length, fieldCashWaiting: true });
      const byCollector = new Map<string, CollectorWaiting>();
      for (const row of rows) {
        if (!row.recordedByUserId) continue;
        const group = byCollector.get(row.recordedByUserId) ?? {
          collectorUserId: row.recordedByUserId,
          collectorName: row.recordedBy?.name ?? "",
          lines: [],
          totalCents: 0,
        };
        group.lines.push(toLine(row));
        group.totalCents += row.amountCents;
        byCollector.set(row.recordedByUserId, group);
      }
      return [...byCollector.values()].sort((a, b) => a.collectorName.localeCompare(b.collectorName));
    },
    async countIn(input) {
      await assertRole(actor, context, COUNT_IN_ROLES, "CashHandIn");
      if (!UUID_SHAPE.test(input.collectorUserId)) throw new Refusal("Choose whose cash this is.");
      if (input.collectorUserId === actor.userId) {
        throw new Refusal("Somebody else counts your cash in. That is what makes the count worth having.");
      }
      if (!Number.isInteger(input.countedCents) || input.countedCents < 0) {
        throw new Refusal("Write what you counted, in rand.");
      }
      const note = input.note?.trim() || null;
      if (note && note.length > 500) throw new Refusal("Keep the note under 500 characters.");
      const outstanding = await tx.premiumEvent.findMany({
        where: { collectedInField: true, handInId: null, recordedByUserId: input.collectorUserId },
        select: { id: true, amountCents: true },
      });
      const given = new Set(input.premiumIds);
      if (
        outstanding.length === 0 ||
        given.size !== input.premiumIds.length ||
        outstanding.length !== given.size ||
        outstanding.some((row) => !given.has(row.id))
      ) {
        throw new Refusal(
          "The receipts on this collector's name changed since the page was opened. Open it again and count against the list it shows now.",
        );
      }
      const expectedCents = outstanding.reduce((sum, row) => sum + row.amountCents, 0);
      if (input.countedCents !== expectedCents && !note) {
        throw new Refusal("What you counted is not what the receipts add up to. Say what happened in the note.");
      }
      const handIn = await tx.cashHandIn.create({
        data: {
          tenantId: actor.tenantId,
          collectorUserId: input.collectorUserId,
          premiumCount: outstanding.length,
          expectedCents,
          countedCents: input.countedCents,
          note,
          confirmedByUserId: actor.userId,
        },
      });
      // WHERE handInId is null again: a second person counting the same
      // cash at the same moment finds nothing left and the database's sum
      // check refuses their hand-in at COMMIT.
      await tx.premiumEvent.updateMany({
        where: { id: { in: outstanding.map((row) => row.id) }, handInId: null },
        data: { handInId: handIn.id },
      });
      await record(tx, actor, context, "CREATE", "CashHandIn", handIn.id, {
        premiums: outstanding.length,
        expectedCents,
        countedCents: input.countedCents,
      });
      return { handInId: handIn.id };
    },
    async recentHandIns() {
      await assertRole(actor, context, COUNT_IN_ROLES, "CashHandIn");
      const rows = await tx.cashHandIn.findMany({
        orderBy: { confirmedAt: "desc" },
        take: 20,
        include: { collector: { select: { name: true } }, confirmedBy: { select: { name: true } } },
      });
      return rows.map((row) => ({
        id: row.id,
        collectorName: row.collector.name,
        confirmedByName: row.confirmedBy.name,
        confirmedAt: row.confirmedAt,
        premiumCount: row.premiumCount,
        expectedCents: row.expectedCents,
        countedCents: row.countedCents,
        note: row.note,
      }));
    },
  };
}
