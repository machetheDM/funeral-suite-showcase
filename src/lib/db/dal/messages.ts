import { createHash } from "node:crypto";
import type {
  MemberMessage,
  MessageSettings,
  MessageStandIn,
  MessageTemplate,
  PushAttemptStatus,
  PushSubscriptionEnd,
  UserRole,
} from "@/generated/prisma/client";
import { isPremiumPeriod } from "@/lib/book-position";
import {
  MAX_STAND_INS,
  isMessageChannel,
  isMessageKind,
  isMessageMode,
  messageValues,
  normalisePhone,
  reminderPlan,
  renderMessage,
  senderConnected,
  templateProblems,
  type HoldReason,
  type MessageChannelName,
  type MessageKindName,
  type MessageModeName,
  type ReminderLine,
} from "@/lib/member-messages";
import { appWordingProblems } from "@/lib/member-wording-rules";
import { parlourDayBounds, parlourDayOf } from "@/lib/parlour-time";
import { PUSH_PER_PHONE_DAILY } from "@/lib/push/config";
import { WAKE_HOURS, inWakeHours, type WakeHours } from "@/lib/push/hours";
import type { PushResult, PushTarget } from "@/lib/push/send";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { BOOK_ROLES } from "../authorize";
import { FAMILY_CASES, withFamilyCases } from "../family-cases";
import { endPermissions, holdReason, lockPush, memberAppOpen, sweepPermissions } from "../push-permissions";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { DEMONSTRATION_MARK, PREMIUM_STEPS, loadMessageSetup, parlourKind } from "./shared";
import type { MessageSetup } from "./types";

/**
 * Member messages (docs/PLAN.md §4). A message to a member is stored as
 * WAITING and goes nowhere. A demonstration SMS to a stand-in is taken
 * from WAITING by the sender in src/lib/sms/ and its result recorded here.
 */
export type MessagesDal = {
  /** How this parlour's messages are set up, with the wording and the stand-ins. */
  setup(): Promise<MessageSetup>;
  /**
   * Which kind of parlour this is and whether the member app is open, for
   * the member page's Messages card. Two small reads, not setup().
   */
  appReceipts(): Promise<{ demoParlour: boolean; trialParlour: boolean; appOpen: boolean }>;
  /**
   * The owner only. LIVE is refused while no sender is connected, and is
   * refused for a DEMO parlour whatever is connected.
   */
  saveSettings(input: {
    mode: MessageModeName;
    reminderDay: number;
    howToPay: string | null;
    holdDaysAfterClaim: number;
  }): Promise<MessageSettings>;
  /** Saving the wording is approving it. Who and when are stored. */
  saveTemplate(kind: MessageKindName, body: string): Promise<MessageTemplate>;
  /**
   * A worker who agreed to receive demonstration messages on the number
   * they gave. `agreed` must be true: the row is their agreement.
   */
  addStandIn(input: {
    name: string;
    phone: string;
    channel: MessageChannelName;
    agreed: boolean;
    userId?: string | null;
  }): Promise<MessageStandIn>;
  removeStandIn(id: string): Promise<void>;
  /**
   * Who owes `period` and what would happen to each: a reminder, or held
   * for a person. Reads; writes no message.
   */
  reminders(period: string): Promise<{ lines: ReminderLine[]; prepared: string[] }>;
  /**
   * Writes one demonstration reminder for each stand-in, each about a
   * different member who would have been reminded. Addressed to the
   * stand-ins. No member is contacted.
   */
  prepareDemonstration(period: string): Promise<MemberMessage[]>;
  recent(): Promise<MessageLogRow[]>;
  forMember(memberId: string): Promise<MessageLogRow[]>;
  /**
   * Takes the demonstration SMS that are waiting, up to what is left of
   * today's limit, and marks them SENDING so no second sender takes them.
   * The caller sends them after this transaction commits: a network call
   * held inside a transaction is a message sent by a rollback.
   * A trial parlour takes `trialLimit` instead: every open trial sends
   * from our one BulkSMS account, so its cap is lower and set apart. Both
   * are required, and a limit that is not a whole number is refused.
   */
  takeDemonstrationSms(
    dailyLimit: number,
    trialLimit: number,
  ): Promise<{ taken: SmsToSend[]; overLimit: number }>;
  /** What BulkSMS said about each message taken. */
  recordSmsResults(results: readonly SmsResult[]): Promise<void>;
  /**
   * The receipt for a recorded premium, placed in the member's own app:
   * a MemberMessage on channel APP and an inbox item that is word for
   * word that message. Only where the member app is open, for a member
   * with a phone set up, from wording a person approved. A held family
   * gets a HELD message and nothing in their app. Never a demonstration:
   * it is the member's own record, read on a phone they set up.
   */
  placeReceiptInApp(premiumEventId: string): Promise<PlaceOutcome>;
  /**
   * The permissions that may be woken for this inbox item: live, on a
   * live phone, of the member it was placed for. Ids only; the address is
   * read again, under the lock, when a phone is claimed.
   */
  pushTargets(inboxItemId: string, now?: Date): Promise<string[]>;
  /**
   * Asks every question about waking one phone for one receipt, under the
   * parlour's push lock, and writes the answer: a SKIPPED attempt that
   * says why, an ended permission, or a SENDING attempt recorded before
   * anything leaves. Never sends.
   */
  claimPush(input: {
    inboxItemId: string;
    subscriptionId: string;
    keyId: string;
    dailyLimit: number;
    now: Date;
    hours?: WakeHours;
  }): Promise<PushClaim>;
  /** A claim the database refused after the checks allowed it, written as SKIPPED so it is never tried again. */
  recordPushSkipped(input: { inboxItemId: string; subscriptionId: string; reason: PushSkipReason }): Promise<void>;
  /** What the push service said, and the end of the permission when it said the phone is gone or the key refused. */
  recordPushResult(attemptId: string, result: PushResult): Promise<void>;
  /** Sent demonstration SMS whose delivery is not yet known, oldest checks first. */
  unsettledSms(): Promise<{ id: string; providerMessageId: string }[]>;
  recordSmsDelivery(updates: readonly SmsDelivery[]): Promise<void>;
  /**
   * A person puts a demonstration SMS that BulkSMS never took back to
   * WAITING: one that was refused, or one left SENDING that they have
   * looked up in the BulkSMS account. Never done by the sender itself.
   */
  retrySms(id: string): Promise<void>;
};

/**
 * What became of a receipt meant for the member's own app. PLACED and HELD
 * wrote a message; the rest wrote nothing, and say why.
 */
export type PlaceOutcome =
  | { outcome: "PLACED"; messageId: string; inboxItemId: string }
  | { outcome: "HELD"; messageId: string; reason: HoldReason }
  | { outcome: "CLOSED" | "NOT_A_RECEIPT" | "NO_PHONE" | "NO_TEMPLATE" | "ALREADY" };

/**
 * Why a phone was not woken for a receipt. Each is written on a SKIPPED
 * attempt, and the receipt is never sent later. CHANGED: the application's
 * checks allowed it and the database's guard, a moment later, did not.
 */
export type PushSkipReason =
  | "QUIET_HOURS"
  | "STALE"
  | "CLOSED"
  | `HELD:${HoldReason}`
  | "PHONE_LIMIT"
  | "PARLOUR_LIMIT"
  | "CHANGED";

/**
 * What claiming one phone for one receipt came to. SEND carries the address
 * to send to, out of the transaction and into the request, and nowhere else.
 * NONE: there is nothing to do, because the permission ended, or the phone
 * was already tried for this receipt, or the two do not belong together.
 */
export type PushClaim =
  | { outcome: "SEND"; attemptId: string; target: PushTarget }
  | { outcome: "SKIPPED"; reason: PushSkipReason }
  | { outcome: "ENDED"; reason: PushSubscriptionEnd }
  | { outcome: "NONE" };

/** A demonstration SMS taken by the sender: who it goes to and what it says. */
export type SmsToSend = { id: string; toPhone: string; body: string };

export type SmsResult = { id: string } & (
  | { ok: true; providerMessageId: string }
  | { ok: false; reason: string }
);

export type SmsDelivery = { id: string; checkedAt: Date } & (
  | { status: "SENT" }
  | { status: "DELIVERED" }
  | { status: "FAILED"; reason: string }
);

/** The latest time a phone was, or was not, woken for an inbox item. */
export type PushAttemptLine = {
  status: PushAttemptStatus;
  reason: string | null;
  httpStatus: number | null;
  claimedAt: Date;
  finishedAt: Date | null;
};

export type MessageLogRow = MemberMessage & {
  member: { fullName: string; membershipNo: string };
  standIn: { name: string } | null;
  /** An APP message that was placed. Null for every other message, and for one that was held. */
  inboxItem: { id: string; placedAt: Date; attempts: PushAttemptLine[] } | null;
};

/** Changing how messages are set up is the owner's. Wording and stand-ins are the office's. */
const MESSAGE_SETTINGS_ROLES: readonly UserRole[] = ["OWNER"];

const MESSAGE_OFFICE_ROLES: readonly UserRole[] = ["OWNER", "ADMIN"];

/** The Messages screen's setup: loadMessageSetup, and whether the member app is open and how many phones allow notifications. */
async function loadMessageScreen(tx: TenantClient, actor: Actor): Promise<MessageSetup> {
  const setup = await loadMessageSetup(tx, actor);
  const appOpen = await memberAppOpen(tx, actor.tenantId);
  // Ended first, so the count is of phones that may really be woken, and a
  // permission past its time loses its address when the office looks, not
  // only when a notification is next attempted.
  await sweepPermissions(tx, new Date());
  const livePermissions = await tx.memberPushSubscription.count({ where: { endedAt: null } });
  return { ...setup, appOpen, appPermissions: { live: livePermissions } };
}

const MESSAGE_LOG_INCLUDE = {
  member: { select: { fullName: true, membershipNo: true } },
  standIn: { select: { name: true } },
  // The latest attempt only: the log says what became of the notification,
  // and a receipt is woken for once per phone, so one line is the story.
  inboxItem: {
    select: {
      id: true,
      placedAt: true,
      attempts: {
        orderBy: { claimedAt: "desc" as const },
        take: 1,
        select: { status: true, reason: true, httpStatus: true, claimedAt: true, finishedAt: true },
      },
    },
  },
} as const;

/** The SHA-256 of a template's words, as the inbox guard works it out (encode(sha256(...), 'hex')). */
function sha256hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function makeMessagesDal(tx: TenantClient, actor: Actor, context: AccessContext): MessagesDal {
  return {
    async setup() {
      await assertRole(actor, context, BOOK_ROLES, "MessageSettings");
      return loadMessageScreen(tx, actor);
    },
    async appReceipts() {
      await assertRole(actor, context, BOOK_ROLES, "MessageSettings");
      // Not loadMessageScreen: the member page needs only these two answers,
      // and opening one family's record must not load every template and
      // stand-in, nor end notification permissions across the parlour as the
      // Messages page does. The tenant row is not audited (parlourKind).
      const parlour = await parlourKind(tx, actor.tenantId);
      return {
        demoParlour: parlour.kind !== "LIVE",
        trialParlour: parlour.kind === "TRIAL",
        appOpen: await memberAppOpen(tx, actor.tenantId),
      };
    },
    async saveSettings(input) {
      await assertRole(actor, context, MESSAGE_SETTINGS_ROLES, "MessageSettings");
      if (!isMessageMode(input.mode)) throw new Refusal("Choose off or demonstration.");
      if (!Number.isInteger(input.reminderDay) || input.reminderDay < 1 || input.reminderDay > 28) {
        throw new Refusal("Choose a day of the month from 1 to 28. Not every month has a 29th.");
      }
      if (
        !Number.isInteger(input.holdDaysAfterClaim) ||
        input.holdDaysAfterClaim < 0 ||
        input.holdDaysAfterClaim > 365
      ) {
        throw new Refusal("Days to hold after a claim must be a whole number from 0 to 365.");
      }
      if (input.mode === "LIVE") {
        const tenant = await tx.tenant.findUnique({
          where: { id: actor.tenantId },
          select: { kind: true },
        });
        // The database refuses this as well. Said here in words a person
        // can act on, rather than as a constraint error. Any parlour that
        // is not live, a trial among them; the words stay the ones the
        // showcase has always been given.
        if (tenant?.kind !== "LIVE") {
          throw new Refusal("A demo parlour cannot send live messages. Its members are not real people.");
        }
        if (!senderConnected()) {
          throw new Refusal(
            "Messages cannot go live yet. Sending to members needs the owner to see every reminder first, and that is not built.",
          );
        }
      }
      const data = {
        mode: input.mode,
        reminderDay: input.reminderDay,
        howToPay: input.howToPay?.trim() || null,
        holdDaysAfterClaim: input.holdDaysAfterClaim,
        updatedAt: new Date(),
        updatedByUserId: actor.userId,
      };
      const row = await tx.messageSettings.upsert({
        where: { tenantId: actor.tenantId },
        create: { tenantId: actor.tenantId, ...data },
        update: data,
      });
      await record(tx, actor, context, "UPDATE", "MessageSettings", row.id, { mode: input.mode });
      return row;
    },
    async saveTemplate(kind, body) {
      await assertRole(actor, context, MESSAGE_OFFICE_ROLES, "MessageTemplate");
      if (!isMessageKind(kind)) throw new Refusal("Unknown kind of message.");
      const problems = templateProblems(body);
      if (problems.length > 0) throw new Refusal(problems.join(" "));
      const data = { body: body.trim(), approvedAt: new Date(), approvedByUserId: actor.userId };
      const row = await tx.messageTemplate.upsert({
        where: { tenantId_kind: { tenantId: actor.tenantId, kind } },
        create: { tenantId: actor.tenantId, kind, ...data },
        update: data,
      });
      await record(tx, actor, context, "UPDATE", "MessageTemplate", row.id, { kind });
      return row;
    },
    async addStandIn(input) {
      await assertRole(actor, context, MESSAGE_OFFICE_ROLES, "MessageStandIn");
      const name = input.name.trim();
      if (!name) throw new Refusal("The worker's name is required, as they give it.");
      if (!isMessageChannel(input.channel)) throw new Refusal("Choose WhatsApp or SMS.");
      const phone = normalisePhone(input.phone);
      if (!phone) {
        throw new Refusal("That is not a South African mobile number. Write it like 082 123 4567.");
      }
      if (!input.agreed) {
        // The row is the agreement. Without it this is a number somebody
        // else typed in, and the first message would be the first they
        // heard of it.
        throw new Refusal("Record that they agreed to receive demonstration messages on this number.");
      }
      const active = await tx.messageStandIn.findMany({
        where: { removedAt: null },
        select: { phone: true },
      });
      if (active.some((person) => person.phone === phone)) {
        throw new Refusal("That number is already a stand-in.");
      }
      if (active.length >= MAX_STAND_INS) {
        throw new Refusal(`A demonstration has at most ${MAX_STAND_INS} stand-ins. Remove one first.`);
      }
      if (input.userId) {
        const user = await tx.user.findUnique({ where: { id: input.userId }, select: { id: true } });
        if (!user) throw new Refusal("That sign-in is not in this parlour.");
      }
      const row = await tx.messageStandIn.create({
        data: {
          tenantId: actor.tenantId,
          name,
          phone,
          channel: input.channel,
          userId: input.userId ?? null,
          recordedByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "CREATE", "MessageStandIn", row.id);
      return row;
    },
    async removeStandIn(id) {
      await assertRole(actor, context, MESSAGE_OFFICE_ROLES, "MessageStandIn", id);
      const existing = await tx.messageStandIn.findUnique({ where: { id }, select: { removedAt: true } });
      if (!existing) throw new Refusal("That stand-in is not in this parlour.");
      if (existing.removedAt) return;
      await tx.messageStandIn.update({ where: { id }, data: { removedAt: new Date() } });
      await record(tx, actor, context, "UPDATE", "MessageStandIn", id, { removed: true });
    },
    async reminders(period) {
      await assertRole(actor, context, BOOK_ROLES, "Member", null, "messages");
      if (!isPremiumPeriod(period)) throw new Refusal("Choose the month the reminders are for.");
      const setup = await loadMessageSetup(tx, actor);
      const members = await tx.member.findMany({
        orderBy: { fullName: "asc" },
        select: {
          id: true,
          fullName: true,
          membershipNo: true,
          monthlyPremiumCents: true,
          createdAt: true,
          messagePhone: true,
          smsConsent: true,
          whatsappConsent: true,
          messagesStoppedAt: true,
          premiumChanges: PREMIUM_STEPS,
          premiums: { where: { period }, select: { kind: true, amountCents: true, period: true } },
          // The funeral a claim names counts as the family's, whatever became
          // of the claim, and so does a case linked to the member directly,
          // and one they are arranging as the informant. Without all three,
          // a family whose funeral is still being arranged would be
          // reminded of a premium because the claim on it was decided
          // weeks ago, or because the funeral is on a sibling's cover.
          ...FAMILY_CASES,
        },
      });
      const prepared = await tx.memberMessage.findMany({
        where: { kind: "MISSED_PREMIUM", period, demonstration: setup.mode !== "LIVE" },
        select: { memberId: true },
      });
      // One entry for the whole list, as for the book.
      await record(tx, actor, context, "READ", "Member", null, {
        count: members.length,
        reminders: period,
      });
      return {
        lines: reminderPlan({
          members: members.map(withFamilyCases),
          period,
          now: new Date(),
          holdDaysAfterClaim: setup.holdDaysAfterClaim,
        }),
        prepared: prepared.map((row) => row.memberId),
      };
    },
    async prepareDemonstration(period) {
      await assertRole(actor, context, BOOK_ROLES, "MemberMessage");
      const setup = await loadMessageSetup(tx, actor);
      if (setup.mode !== "DEMONSTRATION") {
        throw new Refusal("Messages are switched off. The owner turns on demonstration mode first.");
      }
      const template = setup.templates.MISSED_PREMIUM;
      if (!template) {
        throw new Refusal("Nobody has approved the reminder's wording yet. Save it first.");
      }
      if (setup.standIns.length === 0) {
        throw new Refusal("Add a worker as a stand-in first. A demonstration is never sent to a member.");
      }
      const { lines, prepared } = await this.reminders(period);
      const already = new Set(prepared);
      const sendable = lines.filter(
        (line): line is Extract<ReminderLine, { outcome: "SEND" }> =>
          line.outcome === "SEND" && !already.has(line.memberId),
      );
      // One message for each stand-in, each about a different member. The
      // member's name and month are real records; the phone is the
      // stand-in's. The database checks that last part itself.
      const created: MemberMessage[] = [];
      for (const [index, standIn] of setup.standIns.entries()) {
        const line = sendable[index];
        if (!line) break;
        const row = await tx.memberMessage.create({
          data: {
            tenantId: actor.tenantId,
            memberId: line.memberId,
            kind: "MISSED_PREMIUM",
            period,
            channel: standIn.channel,
            toPhone: standIn.phone,
            body:
              DEMONSTRATION_MARK +
              renderMessage(
                template.body,
                messageValues({
                  memberName: line.fullName,
                  period,
                  amountCents: line.owedCents,
                  parlourName: setup.parlourName,
                  howToPay: setup.howToPay,
                }),
              ),
            status: "WAITING",
            demonstration: true,
            standInId: standIn.id,
            createdByUserId: actor.userId,
          },
        });
        created.push(row);
      }
      await record(tx, actor, context, "CREATE", "MemberMessage", null, {
        kind: "MISSED_PREMIUM",
        demonstration: true,
        count: created.length,
        period,
      });
      return created;
    },
    async recent() {
      await assertRole(actor, context, BOOK_ROLES, "MemberMessage");
      const rows = await tx.memberMessage.findMany({
        orderBy: { createdAt: "desc" },
        take: 50,
        include: MESSAGE_LOG_INCLUDE,
      });
      await record(tx, actor, context, "READ", "MemberMessage", null, { count: rows.length });
      return rows;
    },
    async forMember(memberId) {
      await assertRole(actor, context, BOOK_ROLES, "MemberMessage", memberId);
      return tx.memberMessage.findMany({
        where: { memberId },
        orderBy: { createdAt: "desc" },
        take: 50,
        include: MESSAGE_LOG_INCLUDE,
      });
    },
    async takeDemonstrationSms(dailyLimit, trialLimit) {
      await assertRole(actor, context, BOOK_ROLES, "MemberMessage");
      // Both limits, every time, with no default. A trial's left to default
      // to the other gave a trial the showcase's larger allowance whenever a
      // caller forgot it; one that is not a number (a caller in plain
      // JavaScript) would make a NaN that sends nothing and says nothing.
      for (const limit of [dailyLimit, trialLimit]) {
        if (!Number.isInteger(limit) || limit < 0) {
          throw new Refusal("A demonstration SMS limit is a whole number of messages a day, given for a trial and for any other parlour.");
        }
      }
      // Only a demonstration, only SMS, and only to a stand-in who has not
      // been removed since it was written: removing a worker withdraws
      // their agreement, including for what was already waiting. The
      // database refuses a live message past WAITING in any case.
      const waiting = await tx.memberMessage.findMany({
        where: {
          status: "WAITING",
          demonstration: true,
          channel: "SMS",
          standIn: { removedAt: null },
        },
        orderBy: { createdAt: "asc" },
        select: { id: true, toPhone: true, body: true },
      });
      if (waiting.length === 0) return { taken: [], overLimit: 0 };

      // A demonstration is a handful of messages. A limit per parlour day
      // turns a stuck button or a loop into a capped bill rather than an
      // empty BulkSMS account.
      const today = parlourDayBounds(parlourDayOf(new Date()));
      const sentToday = today
        ? await tx.memberMessage.count({ where: { demonstration: true, sentAt: { gte: today.start } } })
        : 0;
      // The kind is read from the database, not passed in: a caller says
      // what each kind of parlour may send, never which kind this one is,
      // so it cannot pass a trial off as the showcase.
      const limit = (await parlourKind(tx, actor.tenantId)).kind === "TRIAL" ? trialLimit : dailyLimit;
      const room = Math.max(0, limit - sentToday);

      const taken: SmsToSend[] = [];
      for (const row of waiting.slice(0, room)) {
        // WAITING in the WHERE makes this a claim: if another request took
        // the row first, nothing is updated and it is not sent twice.
        const claimed = await tx.memberMessage.updateMany({
          where: { id: row.id, status: "WAITING" },
          data: { status: "SENDING", sentAt: new Date() },
        });
        if (claimed.count === 1 && row.toPhone) {
          taken.push({ id: row.id, toPhone: row.toPhone, body: row.body });
        }
      }
      if (taken.length > 0) {
        await record(tx, actor, context, "UPDATE", "MemberMessage", null, {
          sending: taken.length,
          demonstration: true,
        });
      }
      return { taken, overLimit: waiting.length - Math.min(waiting.length, room) };
    },
    async recordSmsResults(results) {
      await assertRole(actor, context, BOOK_ROLES, "MemberMessage");
      for (const result of results) {
        await tx.memberMessage.updateMany({
          where: { id: result.id, status: "SENDING" },
          data: result.ok
            ? { status: "SENT", providerMessageId: result.providerMessageId, reason: null }
            : { status: "FAILED", reason: result.reason },
        });
      }
      if (results.length > 0) {
        await record(tx, actor, context, "UPDATE", "MemberMessage", null, {
          sent: results.filter((result) => result.ok).length,
          failed: results.filter((result) => !result.ok).length,
        });
      }
    },
    async placeReceiptInApp(premiumEventId) {
      await assertRole(actor, context, BOOK_ROLES, "MemberMessage", premiumEventId);
      const premium = await tx.premiumEvent.findUnique({ where: { id: premiumEventId } });
      if (!premium || premium.kind !== "RECEIVED") return { outcome: "NOT_A_RECEIPT" };
      // Asked first, so a second press is told plainly. Two at the same
      // moment both get past this; MemberMessage_one_receipt_per_channel_key
      // stops the second, and placeReceiptQuietly reads that as ALREADY.
      const existing = await tx.memberMessage.findFirst({
        where: { premiumEventId, channel: "APP" },
        select: { id: true },
      });
      if (existing) return { outcome: "ALREADY" };
      // Nothing is written when the app is closed or nobody could read it:
      // a HELD row is for a family a person has to look at, not for a
      // member who never set a phone up.
      if (!(await memberAppOpen(tx, actor.tenantId))) return { outcome: "CLOSED" };
      const phone = await tx.memberDevice.findFirst({
        where: { memberId: premium.memberId, revokedAt: null, expiresAt: { gt: new Date() } },
        select: { id: true },
      });
      if (!phone) return { outcome: "NO_PHONE" };
      const setup = await loadMessageSetup(tx, actor);
      const template = setup.templates.PREMIUM_RECEIVED;
      if (!template) return { outcome: "NO_TEMPLATE" };
      const member = await tx.member.findUniqueOrThrow({
        where: { id: premium.memberId },
        select: { fullName: true },
      });
      // No DEMONSTRATION mark. A demonstration goes to a stand-in's phone;
      // this is the member's own record, on a phone they set up, and the
      // database refuses an APP message marked as a demonstration.
      const body = renderMessage(
        template.body,
        messageValues({
          memberName: member.fullName,
          period: premium.period,
          amountCents: premium.amountCents,
          parlourName: setup.parlourName,
          howToPay: setup.howToPay,
        }),
      );
      // The family first, asked of the database so the guard and this
      // agree; then the wording. A HELD row is written either way, so the
      // office sees on the member's page that a receipt was kept back and
      // why, and it is never placed later.
      const reason: HoldReason | null =
        (await holdReason(tx, actor.tenantId, premium.memberId)) ??
        (appWordingProblems(template.body, setup.howToPay).length > 0 ? "WORDING" : null);
      const message = {
        tenantId: actor.tenantId,
        memberId: premium.memberId,
        kind: "PREMIUM_RECEIVED" as const,
        period: premium.period,
        channel: "APP" as const,
        toPhone: null,
        body,
        demonstration: false,
        standInId: null,
        premiumEventId,
        createdByUserId: actor.userId,
      };
      if (reason) {
        const held = await tx.memberMessage.create({ data: { ...message, status: "HELD", reason } });
        await record(tx, actor, context, "CREATE", "MemberMessage", held.id, {
          kind: "PREMIUM_RECEIVED",
          channel: "APP",
          held: reason,
        });
        return { outcome: "HELD", messageId: held.id, reason };
      }
      const written = await tx.memberMessage.create({ data: { ...message, status: "WAITING" } });
      // The inbox item names the wording as it stands, by its approval
      // time and the SHA-256 of its words. The guard compares both with
      // the template now, so wording changed since the setup was read is
      // refused rather than placed under the new approval.
      const item = await tx.memberInboxItem.create({
        data: {
          tenantId: actor.tenantId,
          memberId: premium.memberId,
          messageId: written.id,
          kind: "PREMIUM_RECEIVED",
          period: premium.period,
          body,
          templateId: template.id,
          templateApprovedAt: template.approvedAt,
          templateSha256: sha256hex(template.body),
        },
      });
      await record(tx, actor, context, "CREATE", "MemberMessage", written.id, {
        kind: "PREMIUM_RECEIVED",
        channel: "APP",
      });
      await record(tx, actor, context, "CREATE", "MemberInboxItem", item.id, { messageId: written.id });
      return { outcome: "PLACED", messageId: written.id, inboxItemId: item.id };
    },
    async pushTargets(inboxItemId, now = new Date()) {
      await assertRole(actor, context, BOOK_ROLES, "MemberPushSubscription");
      const item = await tx.memberInboxItem.findUnique({
        where: { id: inboxItemId },
        select: { memberId: true },
      });
      if (!item) return [];
      // Past their time, they end and lose their address now, rather than
      // being found live and then refused one by one.
      await sweepPermissions(tx, now, { memberId: item.memberId });
      const live = await tx.memberPushSubscription.findMany({
        where: {
          memberId: item.memberId,
          endedAt: null,
          expiresAt: { gt: now },
          device: { revokedAt: null, expiresAt: { gt: now } },
        },
        orderBy: { allowedAt: "asc" },
        select: { id: true },
      });
      await record(tx, actor, context, "READ", "MemberPushSubscription", null, {
        inboxItemId,
        count: live.length,
      });
      return live.map((row) => row.id);
    },
    async claimPush({ inboxItemId, subscriptionId, keyId, dailyLimit, now, hours = WAKE_HOURS }) {
      await assertRole(actor, context, BOOK_ROLES, "MemberPushAttempt", inboxItemId);
      // Everything below is read and then written. Under the lock, two
      // deliveries at the same moment take turns: the second finds the
      // first one's attempt, and its count includes it.
      await lockPush(tx, actor.tenantId);
      const sub = await tx.memberPushSubscription.findUnique({
        where: { id: subscriptionId },
        include: { device: { select: { revokedAt: true, expiresAt: true } } },
      });
      if (!sub || sub.endedAt) return { outcome: "NONE" };
      const end = async (reason: PushSubscriptionEnd): Promise<PushClaim> => {
        await endPermissions(tx, { id: sub.id }, reason, {}, now);
        await record(tx, actor, context, "UPDATE", "MemberPushSubscription", sub.id, { ended: reason });
        return { outcome: "ENDED", reason };
      };
      if (sub.expiresAt <= now) return end("EXPIRED");
      if (sub.device.revokedAt || sub.device.expiresAt <= now) return end("PHONE_ENDED");
      // The phone subscribed to a key this system no longer signs with.
      // A push service refuses that with 403 anyway; ending it here says
      // why, without a request, and the member allows again.
      if (sub.vapidKeyId !== keyId) return end("KEY_CHANGED");
      const tried = await tx.memberPushAttempt.findFirst({
        where: { subscriptionId, inboxItemId },
        select: { id: true },
      });
      if (tried) return { outcome: "NONE" };
      const item = await tx.memberInboxItem.findUnique({
        where: { id: inboxItemId },
        select: { memberId: true, placedAt: true },
      });
      if (!item || item.memberId !== sub.memberId) return { outcome: "NONE" };

      const attempt = {
        tenantId: actor.tenantId,
        memberId: sub.memberId,
        subscriptionId,
        inboxItemId,
        createdByUserId: actor.userId,
      };
      const skip = async (reason: PushSkipReason): Promise<PushClaim> => {
        const row = await tx.memberPushAttempt.create({ data: { ...attempt, status: "SKIPPED", reason } });
        await record(tx, actor, context, "CREATE", "MemberPushAttempt", row.id, { status: "SKIPPED", reason });
        return { outcome: "SKIPPED", reason };
      };
      // In the order a person would ask them. A skipped receipt is never
      // sent later: nothing wakes a family at 07:00 for something recorded
      // the evening before.
      if (!inWakeHours(now, hours)) return skip("QUIET_HOURS");
      if (item.placedAt.getTime() < now.getTime() - 3_600_000) return skip("STALE");
      if (!(await memberAppOpen(tx, actor.tenantId))) return skip("CLOSED");
      const held = await holdReason(tx, actor.tenantId, sub.memberId);
      if (held) return skip(`HELD:${held}`);
      // A SKIPPED attempt woke nobody, so it does not count. The day is
      // the parlour's calendar day, not the server's.
      const day = parlourDayBounds(parlourDayOf(now));
      if (!day) throw new Refusal("The parlour's day could not be worked out.");
      const today = { status: { not: "SKIPPED" as const }, claimedAt: { gte: day.start, lt: day.end } };
      const phoneToday = await tx.memberPushAttempt.count({
        where: { ...today, subscription: { deviceId: sub.deviceId } },
      });
      if (phoneToday >= PUSH_PER_PHONE_DAILY) return skip("PHONE_LIMIT");
      const parlourToday = await tx.memberPushAttempt.count({ where: today });
      if (parlourToday >= dailyLimit) return skip("PARLOUR_LIMIT");

      if (!sub.endpoint || !sub.p256dh || !sub.auth) return { outcome: "NONE" };
      // Recorded before anything leaves. If the process dies after the
      // request, the attempt stays SENDING and is never sent again.
      const row = await tx.memberPushAttempt.create({ data: { ...attempt, status: "SENDING" } });
      await record(tx, actor, context, "CREATE", "MemberPushAttempt", row.id, { status: "SENDING", reason: null });
      return {
        outcome: "SEND",
        attemptId: row.id,
        target: { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth, serviceHost: sub.serviceHost },
      };
    },
    async recordPushSkipped({ inboxItemId, subscriptionId, reason }) {
      await assertRole(actor, context, BOOK_ROLES, "MemberPushAttempt", inboxItemId);
      await lockPush(tx, actor.tenantId);
      const sub = await tx.memberPushSubscription.findUnique({
        where: { id: subscriptionId },
        select: { memberId: true },
      });
      if (!sub) return;
      const row = await tx.memberPushAttempt.create({
        data: {
          tenantId: actor.tenantId,
          memberId: sub.memberId,
          subscriptionId,
          inboxItemId,
          status: "SKIPPED",
          reason,
          createdByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "CREATE", "MemberPushAttempt", row.id, { status: "SKIPPED", reason });
    },
    async recordPushResult(attemptId, result) {
      await assertRole(actor, context, BOOK_ROLES, "MemberPushAttempt", attemptId);
      // Only a SENDING attempt is settled, and once: the guard refuses a
      // second answer, and the WHERE keeps this from asking it to.
      const settled = await tx.memberPushAttempt.updateMany({
        where: { id: attemptId, status: "SENDING" },
        data: {
          status: result.status,
          httpStatus: result.httpStatus,
          reason: result.status === "ACCEPTED" ? null : result.reason.slice(0, 200),
        },
      });
      if (settled.count === 0) return;
      await record(tx, actor, context, "UPDATE", "MemberPushAttempt", attemptId, {
        status: result.status,
        httpStatus: result.httpStatus,
      });
      if (result.status === "FAILED" && result.end) {
        const attempt = await tx.memberPushAttempt.findUniqueOrThrow({
          where: { id: attemptId },
          select: { subscriptionId: true },
        });
        const ended = await endPermissions(tx, { id: attempt.subscriptionId }, result.end);
        if (ended > 0) {
          await record(tx, actor, context, "UPDATE", "MemberPushSubscription", attempt.subscriptionId, {
            ended: result.end,
          });
        }
      }
    },
    async unsettledSms() {
      await assertRole(actor, context, BOOK_ROLES, "MemberMessage");
      // Networks give up on a message within about two days. Past that,
      // BulkSMS has nothing more to say and asking again costs a request.
      const since = new Date(Date.now() - 3 * 86_400_000);
      const rows = await tx.memberMessage.findMany({
        where: { status: "SENT", providerMessageId: { not: null }, sentAt: { gte: since } },
        orderBy: [{ statusCheckedAt: { sort: "asc", nulls: "first" } }, { sentAt: "asc" }],
        take: 20,
        select: { id: true, providerMessageId: true },
      });
      return rows.flatMap((row) => (row.providerMessageId ? [{ id: row.id, providerMessageId: row.providerMessageId }] : []));
    },
    async retrySms(id) {
      await assertRole(actor, context, BOOK_ROLES, "MemberMessage", id);
      // No provider id means BulkSMS never accepted it, so sending it again
      // cannot be a second copy of one that went.
      const reset = await tx.memberMessage.updateMany({
        where: { id, demonstration: true, status: { in: ["FAILED", "SENDING"] }, providerMessageId: null },
        data: { status: "WAITING", reason: null, sentAt: null },
      });
      if (reset.count === 0) throw new Refusal("Only a demonstration that BulkSMS never accepted can be sent again.");
      await record(tx, actor, context, "UPDATE", "MemberMessage", id, { retry: true });
    },
    async recordSmsDelivery(updates) {
      await assertRole(actor, context, BOOK_ROLES, "MemberMessage");
      for (const update of updates) {
        await tx.memberMessage.updateMany({
          where: { id: update.id, status: "SENT" },
          data:
            update.status === "DELIVERED"
              ? { status: "DELIVERED", deliveredAt: update.checkedAt, statusCheckedAt: update.checkedAt }
              : update.status === "FAILED"
                ? { status: "FAILED", reason: update.reason, statusCheckedAt: update.checkedAt }
                : { statusCheckedAt: update.checkedAt },
        });
      }
    },
  };
}
