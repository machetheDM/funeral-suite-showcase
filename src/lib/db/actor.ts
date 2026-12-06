import type { TenantKind, UserRole } from "@/generated/prisma/client";
import type { RoleArea } from "@/lib/roles";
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
  /**
   * The parts of the office the person's role opens (src/lib/roles.ts), or
   * null/absent when they have no role of the owner's making. Read for the
   * menu here; withActor reads it again from the person's row inside its
   * own transaction, and that reading is the one that refuses.
   */
  areas?: readonly RoleArea[] | null;
};

export const NO_SESSION = "No session. Sign in first.";
export const INVALID_SESSION = "Session is invalid or expired.";

/**
 * There is nobody signed in on this request: no cookie, a cookie that does
 * not verify, or a session that is ended, expired or disabled. Its own class
 * so `actorOrSignIn` can send exactly this to the sign-in page and let
 * everything else (the database being unreachable, a bug) be what it is.
 */
export class SignInNeeded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInNeeded";
  }
}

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
    throw new SignInNeeded(NO_SESSION);
  }

  const token = await readSessionToken(cookie);
  if (!token) {
    throw new SignInNeeded(INVALID_SESSION);
  }

  const row = await lookupSessionForAuth(hashToken(token));
  if (!row || row.revokedAt || row.disabledAt || row.expiresAt.getTime() <= Date.now()) {
    throw new SignInNeeded(INVALID_SESSION);
  }

  const actor: Actor = {
    userId: row.userId,
    tenantId: row.tenantId,
    email: row.email,
    role: row.role,
  };
  // Imported here, not at the top: the data layer imports this file.
  const [{ withTenant }, { roleAreasOf }, { SECOND_STEP_ROLES, secondStepRequired }] = await Promise.all([
    import("./tenant-context"),
    import("./dal"),
    import("@/lib/auth/second-step"),
  ]);
  // In a live parlour an owner or admin has no session without the second
  // step (src/lib/auth/second-step.ts). Checked on every request, not only
  // at sign-in, so a session opened before it was required, or kept by
  // somebody whose step was just reset or moved to a new phone, ends here,
  // and the next sign-in asks them to set it up.
  if (SECOND_STEP_ROLES.includes(actor.role)) {
    const step = await withTenant(actor.tenantId, (tx) =>
      tx.$queryRaw<{ secondStepSince: Date | null; kind: TenantKind }[]>`
        SELECT u."secondStepSince", t.kind FROM "User" u JOIN "Tenant" t ON t.id = u."tenantId"
        WHERE u.id = ${actor.userId}::uuid`,
    );
    if (!step[0] || (!step[0].secondStepSince && secondStepRequired(step[0].kind, actor.role))) {
      throw new SignInNeeded(INVALID_SESSION);
    }
  }
  if (actor.role === "OWNER") return actor;
  return { ...actor, areas: await withTenant(actor.tenantId, (tx) => roleAreasOf(tx, actor)) };
}

/**
 * The hash of this request's own session token, or null. For the demo reset
 * alone, which deletes every session in the demo parlour and puts back the
 * one of the owner who pressed the button, so they are not signed out of
 * the page they are looking at.
 */
export async function currentSessionTokenHash(): Promise<string | null> {
  const cookie = await sessionCookieValue();
  if (!cookie) return null;
  const token = await readSessionToken(cookie);
  return token ? hashToken(token) : null;
}

/**
 * The actor for this request, or off to the sign-in page. For pages and
 * actions, which every one began with the same six lines:
 *
 *     let actor;
 *     try { actor = await requireActor(); } catch { redirect("/login"); }
 *
 * The bare catch sent every failure to the sign-in page, so a database that
 * was down, or a bug in the session lookup, looked to the person like being
 * signed out, and was nowhere in the logs. Only a missing or ended session
 * goes to sign in here; anything else is thrown to the error page.
 */
export async function actorOrSignIn(): Promise<Actor> {
  try {
    return await requireActor();
  } catch (error) {
    if (!(error instanceof SignInNeeded)) throw error;
    const { redirect } = await import("next/navigation");
    return redirect("/login");
  }
}
