import { Prisma, type CaseLineKind, type PremiumEvent, type UserRole } from "@/generated/prisma/client";
import { isCaseLineKind, type CaseLineKindName } from "@/lib/case-line-kinds";
import { FIELD_CLOCK_AHEAD_MS, FIELD_OLDEST_MS, FIELD_REFUSALS } from "@/lib/field/run";
import { messageValues, renderMessage } from "@/lib/member-messages";
import { Refusal } from "@/lib/refusal";
import { trialEndsOnDay } from "@/lib/trial/ended";
import { TrialPhoneRefusal, isTrialPhone, markTrialName } from "@/lib/trial/marks";
import type { Actor } from "../actor";
import { holdReason } from "../push-permissions";
import type { TenantClient } from "../tenant-context";
import { record, type AccessContext } from "./audit";
import type { MessageSetup, ParlourKind } from "./types";

/** Helpers more than one accessor uses. One accessor's own helpers live beside it. */

export function parseCaseLineKind(kind: CaseLineKind | CaseLineKindName | string): CaseLineKind {
  if (!isCaseLineKind(kind)) {
    throw new Refusal("Unknown line kind.");
  }
  return kind;
}

/**
 * The mark a paper carries when its parlour is not live: the showcase, or a
 * prospect's trial. Read from the tenant row in the paper's own transaction,
 * so the mark is what the parlour was at the moment of issue.
 *
 * Set here and not by a trigger on the paper tables: every live certificate,
 * statement and quotation would otherwise pay for a check that only a
 * demonstration needs, and the showcase would have to be seeded again. A
 * live parlour's paper never carries the key at all, so its JSON is exactly
 * what it was before the mark existed. A tenant row this transaction cannot
 * read is treated as not live: the cost of that mistake is a paper that
 * says it is a demonstration, never one that passes for proof of cover.
 */
export async function demonstrationMark(tx: TenantClient, tenantId: string): Promise<{ demonstration?: true }> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { kind: true } });
  return tenant?.kind === "LIVE" ? {} : { demonstration: true };
}

export const serviceAssignmentInclude = {
  assignedStaff: { select: { id: true, name: true } },
  assignedVehicle: { select: { id: true, name: true, kind: true } },
} as const;

/**
 * A member's premium changes, as every reading of their months needs them
 * (book-position.ts, premiumOwedFor): in the order recorded.
 */
export const PREMIUM_STEPS = {
  orderBy: { recordedAt: "asc" as const },
  select: { fromPeriod: true, previousCents: true },
};

/** Uuid shape. Anything else is not a roster id, even before RLS hides it. */
export const ROSTER_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function rethrowRosterName(error: unknown, message: string): never {
  // The unique index is lower(btrim(name)). Two creates of "Hearse 1" in
  // the same moment both pass the findFirst; the index is what stops the
  // second row, and the parlour should not see a Prisma error for it.
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    throw new Refusal(message);
  }
  throw error;
}

/**
 * A quotation prints on the parlour's letterhead, so one cannot be issued
 * before the letterhead is saved. Its own class so the case file can send
 * staff to /branding; matched on message text, a reworded sentence would
 * silently turn that link back into a dead end.
 */
export class LetterheadRequiredError extends Refusal {
  constructor() {
    super(
      "A quotation prints on the parlour letterhead, and none is saved yet. Save it under Branding, then issue the quotation again.",
    );
    this.name = "LetterheadRequiredError";
  }
}

// A plan is what the parlour sells, and its terms are frozen once saved:
// the owner's decision, as message settings are.
export const PLAN_SETTINGS_ROLES: readonly UserRole[] = ["OWNER"];

export const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * One read of the tenant row, in the write's own transaction, by every write
 * that a trial changes. Not audited, for the reason the app header's name is
 * not (app-shell.tsx): it is the parlour's own row, not a family's record.
 * Row-level security keeps it to this parlour.
 */
export async function parlourKind(tx: TenantClient, tenantId: string): Promise<ParlourKind> {
  const row = await tx.tenant.findUnique({ where: { id: tenantId }, select: { kind: true, trialEndsOn: true } });
  return { kind: row?.kind ?? null, trialEndsOn: trialEndsOnDay(row?.trialEndsOn ?? null) };
}

/**
 * A person's name as this parlour records it. In a trial, DEMO goes in
 * front, once: everybody in a trial is made up, and the database refuses a
 * name without it (app_trial_person_guard). The data layer writes the word
 * itself so a person typing at a demonstration is not stopped for it.
 * Anywhere else the name is kept exactly as typed.
 */
export function personName(parlour: ParlourKind, name: string): string {
  return parlour.kind === "TRIAL" ? markTrialName(name) : name;
}

/**
 * In a trial, a number from the made-up block or a refusal in a sentence,
 * before the database refuses it in its own words. A blank is no number.
 */
export function assertTrialPhone(parlour: ParlourKind, phone: string | null | undefined): void {
  if (parlour.kind === "TRIAL" && phone && !isTrialPhone(phone)) throw new TrialPhoneRefusal();
}

/** Every demonstration message opens with this, so nobody reads one as real. */
export const DEMONSTRATION_MARK = "DEMONSTRATION. ";

/**
 * The wording, the stand-ins and the settings. Read inside the premium's own
 * transaction when a receipt is written, so it asks nothing of the member
 * app: a premium must never depend on the notification tables, their
 * locks or their migration. loadMessageScreen adds what the Messages screen
 * shows about the app.
 */
export async function loadMessageSetup(
  tx: TenantClient,
  actor: Actor,
): Promise<Omit<MessageSetup, "appOpen" | "appPermissions">> {
  const settings = await tx.messageSettings.findUnique({ where: { tenantId: actor.tenantId } });
  const templates = await tx.messageTemplate.findMany({ where: { tenantId: actor.tenantId } });
  const standIns = await tx.messageStandIn.findMany({
    where: { removedAt: null },
    orderBy: { agreedAt: "asc" },
  });
  const tenant = await tx.tenant.findUnique({
    where: { id: actor.tenantId },
    select: { name: true, kind: true },
  });
  const branding = await tx.tenantBranding.findUnique({
    where: { tenantId: actor.tenantId },
    select: { legalName: true },
  });
  return {
    // No row is the same as off: a parlour that never opened the screen has
    // not switched anything on.
    mode: settings?.mode ?? "OFF",
    reminderDay: settings?.reminderDay ?? 5,
    howToPay: settings?.howToPay ?? null,
    holdDaysAfterClaim: settings?.holdDaysAfterClaim ?? 30,
    smsReceiptsOnAt: settings?.smsReceiptsOnAt ?? null,
    templates: Object.fromEntries(
      templates.map((template) => [
        template.kind,
        { id: template.id, body: template.body, approvedAt: template.approvedAt },
      ]),
    ),
    standIns,
    parlourName: branding?.legalName ?? tenant?.name ?? "",
    // Any parlour that is not live: the showcase and every trial.
    demoParlour: tenant?.kind !== "LIVE",
    trialParlour: tenant?.kind === "TRIAL",
  };
}

/**
 * The receipt for a premium that has just been recorded, by SMS.
 *
 * In demonstration mode it is written for a stand-in, never for the member.
 * In a LIVE parlour whose owner switched SMS receipts on after the preview,
 * it is written for the member's own number, when they gave one for their
 * cover, agreed to SMS and have not said stop. A family held for a person
 * gets a HELD row that says why, and nothing is sent to them.
 *
 * It runs inside the transaction that records the premium, so it must not be
 * able to fail. A premium is recorded whether or not a message can be
 * written: the book runs without the messages, never the other way round.
 * Every condition is checked first and anything missing means no receipt,
 * not an error. The database asks the same questions again (migration
 * 20261117120000) when the sender takes it.
 */
export async function writeReceiptMessage(
  tx: TenantClient,
  actor: Actor,
  context: AccessContext,
  premium: PremiumEvent,
  memberName: string,
): Promise<void> {
  // One small read first. Most parlours have messages off, and recording a
  // premium should not cost five queries to find that out.
  const settings = await tx.messageSettings.findUnique({
    where: { tenantId: actor.tenantId },
    select: { mode: true, smsReceiptsOnAt: true },
  });
  if (settings?.mode === "DEMONSTRATION") {
    await writeDemonstrationReceipt(tx, actor, context, premium, memberName);
  } else if (settings?.smsReceiptsOnAt) {
    await writeMemberReceipt(tx, actor, context, premium, memberName);
  }
}

async function writeDemonstrationReceipt(
  tx: TenantClient,
  actor: Actor,
  context: AccessContext,
  premium: PremiumEvent,
  memberName: string,
): Promise<void> {
  const setup = await loadMessageSetup(tx, actor);
  const template = setup.templates.PREMIUM_RECEIVED;
  if (!template || setup.standIns.length === 0) return;
  // The worker who recorded it, if they are a stand-in: their own phone is
  // the one in the room. Otherwise the first stand-in.
  const standIn = setup.standIns.find((person) => person.userId === actor.userId) ?? setup.standIns[0];
  const body =
    DEMONSTRATION_MARK +
    renderMessage(
      template.body,
      messageValues({
        memberName,
        period: premium.period,
        amountCents: premium.amountCents,
        parlourName: setup.parlourName,
        howToPay: setup.howToPay,
        receiptNo: premium.receiptNo,
      }),
    );
  const row = await tx.memberMessage.create({
    data: {
      tenantId: actor.tenantId,
      memberId: premium.memberId,
      kind: "PREMIUM_RECEIVED",
      period: premium.period,
      channel: standIn.channel,
      toPhone: standIn.phone,
      body,
      status: "WAITING",
      demonstration: true,
      standInId: standIn.id,
      premiumEventId: premium.id,
      createdByUserId: actor.userId,
    },
  });
  await record(tx, actor, context, "CREATE", "MemberMessage", row.id, {
    kind: "PREMIUM_RECEIVED",
    demonstration: true,
  });
}

/**
 * The member's own receipt, by SMS, in a live parlour. Only SMS: there is
 * no WhatsApp sender, and a member who agreed to WhatsApp alone has not
 * agreed to SMS.
 */
async function writeMemberReceipt(
  tx: TenantClient,
  actor: Actor,
  context: AccessContext,
  premium: PremiumEvent,
  memberName: string,
): Promise<void> {
  const parlour = await parlourKind(tx, actor.tenantId);
  if (parlour.kind !== "LIVE") return;
  const member = await tx.member.findUnique({
    where: { id: premium.memberId },
    select: { messagePhone: true, smsConsent: true, messagesStoppedAt: true },
  });
  // No number, no agreement, or a stop: nothing is written. The member's
  // page says why there is no receipt (smsReceiptCover), and a row here
  // would be a message that was never going to anyone.
  if (!member?.messagePhone || !member.smsConsent || member.messagesStoppedAt) return;
  const setup = await loadMessageSetup(tx, actor);
  const template = setup.templates.PREMIUM_RECEIVED;
  if (!template) return;
  const body = renderMessage(
    template.body,
    messageValues({
      memberName,
      period: premium.period,
      amountCents: premium.amountCents,
      parlourName: setup.parlourName,
      howToPay: setup.howToPay,
      receiptNo: premium.receiptNo,
    }),
  );
  // Asked of the database, so the guard and this cannot disagree.
  const held = await holdReason(tx, actor.tenantId, premium.memberId);
  const row = await tx.memberMessage.create({
    data: {
      tenantId: actor.tenantId,
      memberId: premium.memberId,
      kind: "PREMIUM_RECEIVED",
      period: premium.period,
      channel: "SMS",
      toPhone: member.messagePhone,
      body,
      status: held ? "HELD" : "WAITING",
      reason: held,
      demonstration: false,
      premiumEventId: premium.id,
      createdByUserId: actor.userId,
    },
  });
  await record(tx, actor, context, "CREATE", "MemberMessage", row.id, {
    kind: "PREMIUM_RECEIVED",
    channel: "SMS",
    ...(held ? { held } : {}),
  });
}

/**
 * A tap's time is the tablet's clock, checked against this server's: no
 * more than five minutes ahead, no more than fourteen days old. For the
 * cold room this is the only check of the tablet's clock; the office's own
 * forms may record an admission days late, and the table cannot tell the
 * two apart.
 */
export function refuseTabletClock(happenedAt: string): void {
  const at = Date.parse(happenedAt);
  if (at > Date.now() + FIELD_CLOCK_AHEAD_MS) throw new Refusal(FIELD_REFUSALS.clockAhead);
  if (at < Date.now() - FIELD_OLDEST_MS) throw new Refusal(FIELD_REFUSALS.tooOld);
}
