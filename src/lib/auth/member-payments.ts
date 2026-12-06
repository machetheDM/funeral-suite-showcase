import { Prisma } from "@/generated/prisma/client";
import type { MemberPrincipal } from "@/lib/db/member";
import { memberAppOpen } from "@/lib/db/push-permissions";
import { withTenant, type TenantClient } from "@/lib/db/tenant-context";
import { paymentRecord } from "@/lib/member-cover";
import { parlourDayOf } from "@/lib/parlour-time";
import { monthToPay, type MonthToPay } from "@/lib/payments/month-to-pay";
import { paymentReference, type PaymentProviderName } from "@/lib/payments/provider";
import { PROVIDER_ADAPTERS } from "@/lib/payments/providers";
import { bereavementHold } from "./member-hold";
import { recordForMember, recordRefusal } from "./member-audit";

/**
 * A member paying a month's premium from their own phone, when the parlour's
 * owner has switched it on (migration 20261117120000; docs/PLAN.md §4).
 *
 * WHY THIS RUNS AS app_user AND NOT AS app_member
 *
 * Whether the parlour takes payments from the app, and which merchant
 * account they go to, is the parlour's setting, which a member's role holds
 * nothing on. So, as with a request to the office (member-requests.ts),
 * this is asked and written for the member as app_user inside their
 * parlour, every query naming principal.memberId, and recorded as the
 * member. This is the sixth place that acts for a member as app_user.
 *
 * WHAT IT NEVER DOES
 *
 * It never offers a Pay step to a family held for a funeral or a claim, and
 * it never says what paying, or not paying, means for cover. It starts a
 * payment and hands the phone to the provider; the premium is recorded only
 * when the provider's signed notice says the money moved (notice.ts).
 */

type MemberContext = { purpose: string; route: string };

export type PaymentOffer =
  /** The parlour does not take payments from the app. The page shows nothing new. */
  | { kind: "OFF" }
  /** The family is held for a funeral or a claim. Nothing about paying is shown. */
  | { kind: "HELD" }
  /** On, and nothing in the record is owed. */
  | { kind: "NOTHING_OWED" }
  | ({ kind: "OFFER"; provider: PaymentProviderName } & MonthToPay);

type Settings = { provider: PaymentProviderName; merchantAccount: string };

async function settingsOn(tx: TenantClient, tenantId: string): Promise<Settings | null> {
  if (!(await memberAppOpen(tx, tenantId))) return null;
  const row = await tx.paymentSettings.findUnique({
    where: { tenantId },
    select: { memberPaymentsOn: true, provider: true, merchantAccount: true },
  });
  if (!row?.memberPaymentsOn || !row.provider || !row.merchantAccount) return null;
  return { provider: row.provider, merchantAccount: row.merchantAccount };
}

/** The member's own record read again here, as the cover page reads it, to find the month owed. */
async function owedMonth(tx: TenantClient, memberId: string, now: Date): Promise<{ month: MonthToPay | null; membershipNo: string } | null> {
  const member = await tx.member.findUnique({
    where: { id: memberId },
    select: {
      membershipNo: true,
      monthlyPremiumCents: true,
      createdAt: true,
      premiumChanges: { orderBy: { recordedAt: "asc" }, select: { fromPeriod: true, previousCents: true } },
      premiums: { select: { kind: true, amountCents: true, period: true, method: true, createdAt: true } },
    },
  });
  if (!member) return null;
  const lines = paymentRecord({
    monthlyPremiumCents: member.monthlyPremiumCents,
    premiums: member.premiums,
    premiumChanges: member.premiumChanges,
    currentPeriod: parlourDayOf(now).slice(0, 7),
    joinedPeriod: parlourDayOf(member.createdAt).slice(0, 7),
  });
  return { month: monthToPay(lines), membershipNo: member.membershipNo };
}

/** What the Payments page offers this member, if anything. */
export async function paymentOffer(member: MemberPrincipal, context: MemberContext, now = new Date()): Promise<PaymentOffer> {
  const settings = await withTenant(member.tenantId, (tx) => settingsOn(tx, member.tenantId));
  if (!settings) return { kind: "OFF" };
  const hold = await bereavementHold(member, context, now);
  if (hold !== null) return { kind: "HELD" };
  return withTenant(member.tenantId, async (tx) => {
    const owed = await owedMonth(tx, member.memberId, now);
    await recordForMember(tx, member.tenantId, member.memberId, context, {
      action: "READ",
      entity: "PaymentSettings",
      entityId: null,
      meta: { offered: owed?.month ? owed.month.period : null },
    });
    if (!owed?.month) return { kind: "NOTHING_OWED" };
    return { kind: "OFFER", provider: settings.provider, ...owed.month };
  });
}

export type StartOutcome =
  | { kind: "GO"; url: string }
  | { kind: "OFF" | "HELD" | "NOTHING_OWED" | "CHANGED" | "SIGN_IN_AGAIN" | "TOO_MANY" | "TRY_AGAIN" };

const GUARD_SIGNED_IN = "A payment is started from a phone that is signed in now";
const GUARD_OFF = "This parlour does not take payments from the app.";
const GUARD_CLOSED = "The member app is closed for this parlour.";
const GUARD_TOO_MANY = "Ten payments a day is the most a phone may start.";

/**
 * Starts paying `period`, the month the page offered. If the record moved
 * since the page was drawn (the office recorded cash in the meantime) the
 * member is shown the page again rather than charged for a month they no
 * longer owe, or for the wrong amount.
 */
export async function startAppPayment(
  member: MemberPrincipal,
  period: string,
  context: MemberContext,
  now = new Date(),
): Promise<StartOutcome> {
  const hold = await bereavementHold(member, context, now);
  if (hold !== null) return { kind: "HELD" };
  try {
    return await withTenant(member.tenantId, async (tx): Promise<StartOutcome> => {
      const settings = await settingsOn(tx, member.tenantId);
      if (!settings) return { kind: "OFF" };
      const owed = await owedMonth(tx, member.memberId, now);
      if (!owed?.month) return { kind: "NOTHING_OWED" };
      if (owed.month.period !== period) return { kind: "CHANGED" };
      const row = await tx.appPayment.create({
        data: {
          tenantId: member.tenantId,
          memberId: member.memberId,
          period: owed.month.period,
          amountCents: owed.month.amountCents,
          provider: settings.provider,
          merchantAccount: settings.merchantAccount,
          startedOnDeviceId: member.deviceId,
          startedInSessionId: member.sessionId,
        },
        select: { id: true },
      });
      await recordForMember(tx, member.tenantId, member.memberId, context, {
        action: "CREATE",
        entity: "AppPayment",
        entityId: row.id,
        meta: { period: owed.month.period, amountCents: owed.month.amountCents, provider: settings.provider },
      });
      const url = PROVIDER_ADAPTERS[settings.provider].checkoutUrl({
        paymentId: row.id,
        tenantId: member.tenantId,
        merchantAccount: settings.merchantAccount,
        amountCents: owed.month.amountCents,
        period: owed.month.period,
        reference: paymentReference(owed.membershipNo, owed.month.period),
        noticePath: `/pay/notice/${settings.provider.toLowerCase()}/${member.tenantId}`,
        returnPath: `/my/payments?started=${row.id}`,
      });
      return { kind: "GO", url };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const refused: StartOutcome["kind"] | null = message.includes(GUARD_SIGNED_IN)
      ? "SIGN_IN_AGAIN"
      : message.includes(GUARD_OFF) || message.includes(GUARD_CLOSED)
        ? "OFF"
        : message.includes(GUARD_TOO_MANY)
          ? "TOO_MANY"
          : null;
    if (refused) {
      await recordRefusal(member.tenantId, member.memberId, context, {
        action: "CREATE",
        entity: "AppPayment",
        entityId: null,
        meta: { period, refused },
      });
      return { kind: refused } as StartOutcome;
    }
    console.error("A member's payment was not started", {
      code: error instanceof Prisma.PrismaClientKnownRequestError ? error.code : error instanceof Error ? error.name : null,
    });
    return { kind: "TRY_AGAIN" };
  }
}
