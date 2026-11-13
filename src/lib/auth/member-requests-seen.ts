import type { MemberPrincipal } from "@/lib/db/member";
import { withTenant } from "@/lib/db/tenant-context";
import { recordForMember } from "./member-audit";

/**
 * Which of a member's requests the office has looked at since this phone
 * last opened Ask the office (MemberDevice.requestsSeenAt, migration
 * 20261023090000). That is the whole of telling a member their request
 * was closed: news in the app, on Home and on More, until they open it.
 * No phone is woken for it; a push says only what the licence holder
 * approved, and that is receipts.
 *
 * Read and written as app_user for the reason member-inbox-seen.ts gives:
 * the time is kept on the phone's own row, which app_member holds nothing
 * on. Every query names this member and this phone, and is recorded as the
 * member. The requests themselves are never changed.
 */

type MemberContext = { purpose: string; route: string };

export type RequestNews = {
  /** Requests closed, done or not, after this phone last opened Ask the office. */
  answered: number;
  /** When this phone last opened Ask the office, or null if it never has. */
  seenAt: Date | null;
};

export async function requestNews(member: MemberPrincipal, context: MemberContext): Promise<RequestNews> {
  return withTenant(member.tenantId, async (tx) => {
    const phone = await tx.memberDevice.findFirst({
      where: { id: member.deviceId, memberId: member.memberId },
      select: { requestsSeenAt: true },
    });
    const seenAt = phone?.requestsSeenAt ?? null;
    const answered = await tx.memberRequest.count({
      where: {
        memberId: member.memberId,
        status: { not: "OPEN" },
        ...(seenAt ? { handledAt: { gt: seenAt } } : {}),
      },
    });
    await recordForMember(tx, member.tenantId, member.memberId, context, {
      action: "READ",
      entity: "MemberRequest",
      entityId: null,
      meta: { answered },
    });
    return { answered, seenAt };
  });
}

/**
 * This phone has opened Ask the office now, by the database's clock. Only
 * a phone still set up for this member is marked.
 */
export async function markRequestsSeen(member: MemberPrincipal, context: MemberContext): Promise<boolean> {
  return withTenant(member.tenantId, async (tx) => {
    const marked = await tx.$executeRaw`
      UPDATE "MemberDevice" SET "requestsSeenAt" = app_now_utc()
       WHERE "id" = ${member.deviceId}::uuid AND "memberId" = ${member.memberId}::uuid AND "revokedAt" IS NULL`;
    if (marked === 0) return false;
    await recordForMember(tx, member.tenantId, member.memberId, context, {
      action: "UPDATE",
      entity: "MemberDevice",
      entityId: member.deviceId,
      meta: { requestsSeen: true },
    });
    return true;
  });
}
