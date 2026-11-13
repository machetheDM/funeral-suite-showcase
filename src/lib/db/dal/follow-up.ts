import type { MemberCall } from "@/generated/prisma/client";
import {
  MEMBER_CALLS_SHOWN,
  followUpList,
  parseCallInput,
  type CallInput,
  type FollowUpFlag,
  type FollowUpList,
} from "@/lib/follow-up";
import type { HoldReason } from "@/lib/member-messages";
import { parlourDayOf } from "@/lib/parlour-time";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { BOOK_ROLES } from "../authorize";
import { FAMILY_CASES, withFamilyCases } from "../family-cases";
import { holdReason } from "../push-permissions";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PREMIUM_STEPS } from "./shared";

/**
 * Members with a month short among the last twelve, and the calls the
 * office makes about it. Anyone who works the book; a driver is refused
 * as from the book. Nothing here decides anything about cover: the list
 * says which months show no payment, and a person phones.
 */
export type FollowUpDal = {
  /**
   * The whole list in one read and one audit row, with counts only: the
   * trail is read more widely than the book, so no name or number goes
   * into it. `only` narrows the sections to Lapsed or Behind.
   */
  list(only?: FollowUpFlag | null): Promise<FollowUpScreen>;
  /** The calls logged to one member, and whether one may be logged now. */
  callsFor(memberId: string): Promise<MemberCalls>;
  /**
   * Logs a call the office made. The database stamps the moment, refuses
   * a member who has not agreed to be phoned or whose family is held, and
   * ends the permission itself when they asked not to be called again, or
   * when the number reached somebody else.
   */
  logCall(memberId: string, input: CallInput): Promise<MemberCall>;
};

/** The follow-up page: the list, and whether this parlour's numbers may be dialled. */
export type FollowUpScreen = FollowUpList & {
  /** A demonstration parlour. Its numbers were made up and are never dialled. */
  demoParlour: boolean;
  /** Of those, a trial: the page calls it a trial parlour, as the banner does. */
  trialParlour: boolean;
};

/** A call as the member's page lists it, with the name of who made it. */
export type MemberCallLine = MemberCall & { calledBy: { name: string } };

export type MemberCalls = {
  /** Newest first, at most MEMBER_CALLS_SHOWN. */
  calls: MemberCallLine[];
  /** Every call logged to them, shown or not. */
  total: number;
  /**
   * Why this family is held, asked of the database (app_message_hold_reason),
   * or null. NOT_ON_COVER holds no call: it is not a family held for a person.
   */
  hold: HoldReason | null;
  /** Whether a call may be logged now: the questions the database asks before it takes one. */
  callable: boolean;
};

export function makeFollowUpDal(tx: TenantClient, actor: Actor, context: AccessContext): FollowUpDal {
  return {
    async list(only) {
      await assertRole(actor, context, BOOK_ROLES, "Member");
      const settings = await tx.messageSettings.findUnique({
        where: { tenantId: actor.tenantId },
        select: { holdDaysAfterClaim: true },
      });
      const tenant = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { kind: true } });
      const rows = await tx.member.findMany({
        orderBy: { fullName: "asc" },
        select: {
          id: true,
          fullName: true,
          membershipNo: true,
          monthlyPremiumCents: true,
          createdAt: true,
          messagePhone: true,
          callConsent: true,
          messagesStoppedAt: true,
          // Every event, not only the window's: the last payment can be
          // older than twelve months, and a row that said "none" for a
          // member who paid two years ago would be wrong.
          premiumChanges: PREMIUM_STEPS,
          premiums: { select: { kind: true, amountCents: true, period: true, createdAt: true } },
          // The family's funerals and claims, as the reminders read them,
          // so a family held there is held here (familyHold), a funeral
          // the member is arranging as the informant among them.
          ...FAMILY_CASES,
          plan: { select: { name: true, tier: true } },
          calls: {
            orderBy: { calledAt: "desc" },
            take: 1,
            select: { calledAt: true, outcome: true, calledBy: { select: { name: true } } },
          },
        },
      });
      const now = new Date();
      const list = followUpList({
        members: rows.map(({ calls, ...member }) => ({
          ...withFamilyCases(member),
          lastCall: calls[0]
            ? { calledAt: calls[0].calledAt, calledBy: calls[0].calledBy.name, outcome: calls[0].outcome }
            : null,
        })),
        currentPeriod: parlourDayOf(now).slice(0, 7),
        now,
        holdDaysAfterClaim: settings?.holdDaysAfterClaim ?? 30,
        only: only ?? null,
      });
      // One entry for the visit, as for the book, and counts only. A name
      // or a number here would put "this family is behind" in a trail
      // that more people read than the book, and a held family's name in
      // it would undo the reason they were held.
      await record(tx, actor, context, "READ", "Member", null, {
        count: rows.length,
        followUp: true,
        only: only ?? null,
        toPhone: list.toPhone.length,
        noPermission: list.noPermission.length,
        held: list.held.reduce((sum, line) => sum + line.count, 0),
      });
      // Any parlour that is not live. It also decides callNumber, so a
      // trial's made-up numbers are shown with no link to dial.
      return { ...list, demoParlour: tenant?.kind !== "LIVE", trialParlour: tenant?.kind === "TRIAL" };
    },
    async callsFor(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "Member", memberId);
      const member = await tx.member.findUnique({
        where: { id: memberId },
        select: { callConsent: true, messagePhone: true },
      });
      const calls = member
        ? await tx.memberCall.findMany({
            where: { memberId },
            orderBy: { calledAt: "desc" },
            take: MEMBER_CALLS_SHOWN,
            include: { calledBy: { select: { name: true } } },
          })
        : [];
      // Counted apart, so the page can say the list is cut rather than
      // let the newest fifty pass for the whole history.
      const total = member ? await tx.memberCall.count({ where: { memberId } }) : 0;
      const hold = await holdReason(tx, actor.tenantId, memberId);
      // What was said on a call is part of the family's file. The read is
      // recorded against the member, so "who looked at this family's
      // file" finds it.
      await record(tx, actor, context, "READ", "Member", memberId, { calls: calls.length });
      const familyHeld = hold !== null && hold !== "NOT_ON_COVER";
      return {
        calls,
        total,
        hold,
        callable: member !== null && member.callConsent && member.messagePhone !== null && !familyHeld,
      };
    },
    async logCall(memberId, input) {
      await assertRole(actor, context, BOOK_ROLES, "MemberCall", memberId);
      const parsed = parseCallInput({ outcome: input.outcome, note: input.note ?? "" });
      if (!parsed.ok) throw new Refusal(parsed.error);
      const member = await tx.member.findUnique({
        where: { id: memberId },
        select: { callConsent: true, messagePhone: true },
      });
      if (!member) throw new Refusal("That member is not on this parlour's book.");
      // Asked first so the office reads the sentence the guard would
      // refuse with, not a trigger's error as Prisma wraps it. The guard
      // (MemberCall_guard) is still the rule: it asks again, with the
      // member's row locked, at the moment of writing.
      if (!member.callConsent || member.messagePhone === null) {
        throw new Refusal("A call is logged only to a number the member agreed to be phoned on.");
      }
      const hold = await holdReason(tx, actor.tenantId, memberId);
      if (hold !== null && hold !== "NOT_ON_COVER") {
        throw new Refusal("This family is held for a person. Nobody phones them about premiums now.");
      }
      const row = await tx.memberCall.create({
        data: {
          tenantId: actor.tenantId,
          memberId,
          calledByUserId: actor.userId,
          outcome: parsed.value.outcome,
          note: parsed.value.note,
        },
      });
      // The outcome only. The note is what a family said about their
      // money, and the number is theirs: neither belongs in a trail read
      // more widely than the book.
      await record(tx, actor, context, "CREATE", "MemberCall", row.id, { outcome: row.outcome });
      return row;
    },
  };
}
