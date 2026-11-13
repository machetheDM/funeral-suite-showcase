import { MEMBER_DEVICE_COOKIE, MEMBER_SESSION_COOKIE } from "@/lib/auth/cookie";
import { lookupMemberSession } from "@/lib/auth/lookups";
import { hashToken, readMemberToken } from "@/lib/auth/token";
import { withTenant } from "./tenant-context";

/**
 * Who is reading on a member's phone.
 *
 * Not an Actor. It has no user id, no email and no role, so it cannot be
 * handed to withActor by mistake and open the staff data layer: a member's
 * pages reach the database only through withMember (member-dal.ts), which
 * runs as app_member.
 */
export type MemberPrincipal = {
  tenantId: string;
  memberId: string;
  deviceId: string;
  sessionId: string;
};

export const NO_MEMBER_SESSION = "No member session. Enter your PIN.";
export const INVALID_MEMBER_SESSION = "Member session is invalid or expired.";

type MemberCookies = { session?: string; device?: string };

let override: MemberCookies | undefined;
let overrideSet = false;

/**
 * Tests only, the twin of withSessionCookieForTests: lets requireMember and
 * the sign-in functions run outside a Next request without taking a parlour
 * or a member from the caller.
 */
export function withMemberCookiesForTests<T>(cookies: MemberCookies, fn: () => Promise<T>): Promise<T> {
  const previous = override;
  const previousSet = overrideSet;
  override = cookies;
  overrideSet = true;
  return fn().finally(() => {
    override = previous;
    overrideSet = previousSet;
  });
}

/** True only inside withMemberCookiesForTests: setting a cookie is then a no-op. */
export function memberCookiesOverridden(): boolean {
  return overrideSet;
}

export async function memberCookie(which: "session" | "device"): Promise<string | undefined> {
  if (overrideSet) return override?.[which];
  try {
    const { cookies } = await import("next/headers");
    return (await cookies()).get(which === "session" ? MEMBER_SESSION_COOKIE : MEMBER_DEVICE_COOKIE)?.value;
  } catch {
    // No request, no cookie jar: the same as no session.
    return undefined;
  }
}

/**
 * The member for this request, from the session cookie and nothing else.
 *
 * The parlour and the member come from the session row the cookie hashes
 * to. A member id in the URL or a form cannot change whose cover is read,
 * for the reason requireActor takes no tenant: there is nowhere to put one.
 * The phone the session was opened on must still be enrolled, so ending a
 * phone at the office ends its session on the next page.
 *
 * A session that was ended, by a newer sign-in or by the office ending the
 * phone, and is still presented is recorded in that parlour as the member.
 * A lost phone the office ended, still being opened, is the read worth
 * finding later. One that merely ran out of time is routine and is not.
 */
export async function requireMember(now: Date = new Date()): Promise<MemberPrincipal> {
  const cookie = await memberCookie("session");
  if (!cookie) throw new Error(NO_MEMBER_SESSION);

  const token = await readMemberToken(cookie, "fs:member-session");
  if (!token) throw new Error(INVALID_MEMBER_SESSION);

  const row = await lookupMemberSession(hashToken(token));
  if (row && (row.revokedAt || row.deviceRevokedAt)) {
    await withTenant(row.tenantId, (tx) =>
      tx.auditLog.create({
        data: {
          tenantId: row.tenantId,
          actorMemberId: row.memberId,
          action: "LOGIN_FAILED",
          entity: "MemberSession",
          entityId: row.id,
          route: "/my",
          purpose: "member page refused an ended session",
          meta: { reason: row.deviceRevokedAt ? "phone ended" : "session ended" },
        },
      }),
    );
  }
  if (
    !row ||
    row.revokedAt ||
    row.deviceRevokedAt ||
    row.expiresAt.getTime() <= now.getTime() ||
    row.deviceExpiresAt.getTime() <= now.getTime()
  ) {
    throw new Error(INVALID_MEMBER_SESSION);
  }

  return { tenantId: row.tenantId, memberId: row.memberId, deviceId: row.deviceId, sessionId: row.id };
}
