import type { MemberPrincipal } from "@/lib/db/member";
import { withTenant } from "@/lib/db/tenant-context";
import { recordForMember } from "./member-audit";

/**
 * Which of a member's messages are new on this phone: placed after the
 * phone last opened Messages (MemberDevice.inboxSeenAt, migration
 * 20261022100000).
 *
 * WHY THIS RUNS AS app_user AND NOT AS app_member
 *
 * The time is kept on the phone's own row, beside its PIN hash and token
 * hash, which app_member holds nothing on and should not. So it is read and
 * written for the member as app_user, naming the member and this phone
 * explicitly, as notifications are (member-push.ts), and recorded as the
 * member. The messages themselves are never changed: being new is about
 * the phone, not the message.
 */

type MemberContext = { purpose: string; route: string };

export type InboxNews = {
  /** Messages placed after this phone last opened Messages. Every one, on a phone that never has. */
  unread: number;
  /** When this phone last opened Messages, or null if it never has. */
  seenAt: Date | null;
};

export async function inboxNews(member: MemberPrincipal, context: MemberContext): Promise<InboxNews> {
  return withTenant(member.tenantId, async (tx) => {
    const phone = await tx.memberDevice.findFirst({
      where: { id: member.deviceId, memberId: member.memberId },
      select: { inboxSeenAt: true },
    });
    const seenAt = phone?.inboxSeenAt ?? null;
    const unread = await tx.memberInboxItem.count({
      where: { memberId: member.memberId, ...(seenAt ? { placedAt: { gt: seenAt } } : {}) },
    });
    await recordForMember(tx, member.tenantId, member.memberId, context, {
      action: "READ",
      entity: "MemberInboxItem",
      entityId: null,
      meta: { unread },
    });
    return { unread, seenAt };
  });
}

/**
 * This phone has opened Messages now, by the database's clock. Only a
 * phone still set up for this member is marked; anything else marks
 * nothing and says so.
 */
export async function markInboxSeen(member: MemberPrincipal, context: MemberContext): Promise<boolean> {
  return withTenant(member.tenantId, async (tx) => {
    const marked = await tx.$executeRaw`
      UPDATE "MemberDevice" SET "inboxSeenAt" = app_now_utc()
       WHERE "id" = ${member.deviceId}::uuid AND "memberId" = ${member.memberId}::uuid AND "revokedAt" IS NULL`;
    if (marked === 0) return false;
    await recordForMember(tx, member.tenantId, member.memberId, context, {
      action: "UPDATE",
      entity: "MemberDevice",
      entityId: member.deviceId,
      meta: { inboxSeen: true },
    });
    return true;
  });
}
