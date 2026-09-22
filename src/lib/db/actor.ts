import type { UserRole } from "@/generated/prisma/client";
import { SESSION_COOKIE } from "@/lib/auth/cookie";
import { lookupSessionForAuth } from "@/lib/auth/lookups";
import { hashToken, readSessionToken } from "@/lib/auth/token";

/**
 * Who is doing something, and on whose behalf.
 *
 * This is the only place a tenant id enters the data layer. `withActor` reads
 * `tenantId` from here and nowhere else — there is deliberately no parameter
 * for it — so a route handler cannot open a context for a parlour its user
 * does not belong to, however the id arrived in the request.
 */
export type Actor = {
  userId: string;
  tenantId: string;
  /**
   * Copied into every audit row rather than joined. The trail has to stay
   * readable after a staff member is removed, and "who looked at this file"
   * is a worse answer if it comes back as a dangling uuid.
   */
  email: string;
  role: UserRole;
};

export const NO_SESSION = "No session. Sign in first.";
export const INVALID_SESSION = "Session is invalid or expired.";

let cookieOverride: string | undefined;
let cookieOverrideSet = false;

/**
 * Tests only. Lets `requireActor` run outside a Next request without
 * changing its signature or taking a tenant from the caller.
 */
export function withSessionCookieForTests<T>(
  value: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = cookieOverride;
  const previousSet = cookieOverrideSet;
  cookieOverride = value;
  cookieOverrideSet = true;
  return fn().finally(() => {
    cookieOverride = previous;
    cookieOverrideSet = previousSet;
  });
}

async function sessionCookieValue(): Promise<string | undefined> {
  if (cookieOverrideSet) return cookieOverride;
  try {
    const { cookies } = await import("next/headers");
    return (await cookies()).get(SESSION_COOKIE)?.value;
  } catch {
    // Outside a Next request there is no cookie jar. Fail closed: same as
    // no session, rather than inventing an actor so a test or script can
    // proceed.
    return undefined;
  }
}

/**
 * The actor for this request, from the session cookie.
 *
 * Does not take a tenant from the URL, a header, or a form field. The tenant
 * comes from the Session row the cookie hashes to, and nowhere else — the
 * same reason `withActor` has no tenant parameter. A parlour slug in the
 * path cannot widen what this returns.
 */
export async function requireActor(): Promise<Actor> {
  const cookie = await sessionCookieValue();
  if (!cookie) {
    throw new Error(NO_SESSION);
  }

  const token = await readSessionToken(cookie);
  if (!token) {
    throw new Error(INVALID_SESSION);
  }

  const row = await lookupSessionForAuth(hashToken(token));
  if (!row || row.revokedAt || row.disabledAt || row.expiresAt.getTime() <= Date.now()) {
    throw new Error(INVALID_SESSION);
  }

  return {
    userId: row.userId,
    tenantId: row.tenantId,
    email: row.email,
    role: row.role,
  };
}
