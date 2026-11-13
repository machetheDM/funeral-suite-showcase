import type { Prisma, PushSubscriptionEnd } from "@/generated/prisma/client";
import type { HoldReason } from "@/lib/member-messages";
import type { TenantClient } from "./tenant-context";

/**
 * A phone's permission to be woken, ended and swept, and the two questions
 * the database answers about the member app. All of it runs as app_user,
 * inside the caller's transaction: src/lib/db/dal/ for the office and the sender,
 * src/lib/auth/member-push.ts for the member on their own phone. app_member
 * holds nothing on the permissions table, because a permission holds the
 * push service's address for the phone.
 *
 * The database decides the rest (migration 20261008090100): a permission is
 * ended once, its address is wiped when it is, and its end time is the
 * database's own clock. The `now` passed here only chooses which rows match.
 */

/** What an ended permission holds of the phone's address: nothing. */
export const ENDED_ADDRESS = { endpoint: null, p256dh: null, auth: null } as const;

/**
 * Ends the live permissions matching `where`, and wipes their addresses.
 * `endedAt: null` is always in the WHERE, so an ended one is never touched
 * twice: the database refuses that, and the first reason recorded is the
 * one that stands.
 */
export async function endPermissions(
  tx: TenantClient,
  where: Prisma.MemberPushSubscriptionWhereInput,
  reason: PushSubscriptionEnd,
  by: { userId?: string; sessionId?: string } = {},
  now = new Date(),
): Promise<number> {
  const ended = await tx.memberPushSubscription.updateMany({
    where: { ...where, endedAt: null },
    data: {
      endedAt: now,
      endedReason: reason,
      endedByUserId: by.userId ?? null,
      endedBySessionId: by.sessionId ?? null,
      ...ENDED_ADDRESS,
    },
  });
  return ended.count;
}

/**
 * Permissions past their time, or on a phone past its own, end and lose
 * their address now, not at the next notification. Without this, a family
 * that never paid again would keep a push address on file for a phone
 * nobody may wake.
 */
export async function sweepPermissions(
  tx: TenantClient,
  now: Date,
  where: Prisma.MemberPushSubscriptionWhereInput = {},
): Promise<number> {
  const expired = await endPermissions(tx, { ...where, expiresAt: { lte: now } }, "EXPIRED", {}, now);
  const phoneEnded = await endPermissions(
    tx,
    { ...where, device: { OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: now } }] } },
    "PHONE_ENDED",
    {},
    now,
  );
  return expired + phoneEnded;
}

/**
 * One parlour's permissions and attempts, one transaction at a time. The
 * daily counts and "one attempt per receipt per phone" are read and then
 * written; without the lock, two deliveries at the same moment each count
 * four and both send the fifth. Released when the transaction ends.
 */
export async function lockPush(tx: TenantClient, tenantId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"push:" + tenantId}, 0))`;
}

/** Whether the member app is open in this parlour: a DEMO parlour whose messages are in demonstration mode. */
export async function memberAppOpen(tx: TenantClient, tenantId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ open: boolean }[]>`SELECT app_member_app_open(${tenantId}::uuid) AS open`;
  return rows[0]?.open === true;
}

/**
 * Why this member's family is held for a person, or null, asked of the
 * database so the application and the guards can never disagree about it.
 * appHoldReason in src/lib/member-messages.ts asks the same questions for
 * the reminder list, and hold-parity.test.ts holds the two together.
 */
export async function holdReason(tx: TenantClient, tenantId: string, memberId: string): Promise<HoldReason | null> {
  const rows = await tx.$queryRaw<{ reason: string | null }[]>`
    SELECT app_message_hold_reason(${tenantId}::uuid, ${memberId}::uuid) AS reason`;
  return (rows[0]?.reason ?? null) as HoldReason | null;
}
