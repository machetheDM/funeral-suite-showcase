import { withActor } from "@/lib/db/dal";
import type { Actor } from "@/lib/db/actor";
import { SESSION_COOKIE, sessionCookieOptions } from "./cookie";
import { dummyPasswordHash, verifyPassword } from "./password";
import { hashToken, newSessionToken, readSessionToken, signSessionCookie } from "./token";
import { lookupSessionForAuth, lookupUserForLogin } from "./lookups";

/**
 * Credentials login and logout. No product UI lives here.
 *
 * LOGIN_FAILED cannot be written without a tenantId — AuditLog is
 * tenant-scoped. An unknown email has no parlour. Inventing a system tenant,
 * or skipping RLS to log it, is the admin-bypass class of mistake. So:
 * unknown email → dummy argon2 verify (timing) → generic error → no audit
 * row. Wrong password or a disabled account → LOGIN_FAILED in that parlour,
 * same generic error. The generic error is load-bearing: a different message
 * for "no such user" is how you enumerate the book.
 */

export const INVALID_CREDENTIALS = "Invalid email or password";

const loginContext = { purpose: "staff login", route: "/login" };

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

async function setCookie(value: string, expiresAt: Date): Promise<void> {
  try {
    const { cookies } = await import("next/headers");
    (await cookies()).set(SESSION_COOKIE, value, sessionCookieOptions(expiresAt));
  } catch {
    // Tests and scripts have no request store. The caller still receives
    // cookieValue and can feed it to requireActor via the test helper.
  }
}

async function clearCookie(): Promise<void> {
  try {
    const { cookies } = await import("next/headers");
    (await cookies()).delete(SESSION_COOKIE);
  } catch {
    // Same as setCookie: nothing to clear outside a Next request.
  }
}

async function recordLoginFailed(actor: Actor): Promise<void> {
  await withActor(actor, loginContext, async (dal) => {
    await dal.unaudited.auditLog.create({
      data: {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "LOGIN_FAILED",
        entity: "User",
        entityId: actor.userId,
        route: loginContext.route,
        purpose: loginContext.purpose,
      },
    });
  });
}

function actorFromUser(user: { id: string; tenantId: string; email: string; role: Actor["role"] }): Actor {
  return {
    userId: user.id,
    tenantId: user.tenantId,
    email: user.email,
    role: user.role,
  };
}

export async function login(
  email: string,
  password: string,
): Promise<{ actor: Actor; cookieValue: string }> {
  const user = await lookupUserForLogin(email);
  const hash = user?.passwordHash ?? (await dummyPasswordHash());
  const passwordOk = await verifyPassword(hash, password);

  if (!user || !passwordOk || user.disabledAt) {
    if (user) {
      await recordLoginFailed(actorFromUser(user));
    }
    throw new AuthError(INVALID_CREDENTIALS);
  }

  const actor = actorFromUser(user);
  const issued = newSessionToken();
  const cookieValue = await signSessionCookie(issued.token, issued.expiresAt);

  await withActor(actor, loginContext, async (dal) => {
    await dal.unaudited.session.updateMany({
      where: { userId: actor.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const session = await dal.unaudited.session.create({
      data: {
        tenantId: actor.tenantId,
        userId: actor.userId,
        tokenHash: issued.tokenHash,
        expiresAt: issued.expiresAt,
      },
    });
    await dal.unaudited.auditLog.create({
      data: {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "LOGIN",
        entity: "Session",
        entityId: session.id,
        route: loginContext.route,
        purpose: loginContext.purpose,
      },
    });
  });

  await setCookie(cookieValue, issued.expiresAt);
  return { actor, cookieValue };
}

export async function logout(cookieValue?: string): Promise<void> {
  const value = cookieValue ?? (await readCookieFromRequest());
  if (value) {
    const token = await readSessionToken(value);
    if (token) {
      const row = await lookupSessionForAuth(hashToken(token));
      if (row) {
        const actor: Actor = {
          userId: row.userId,
          tenantId: row.tenantId,
          email: row.email,
          role: row.role,
        };
        await withActor(actor, { purpose: "staff logout", route: "/login" }, async (dal) => {
          await dal.unaudited.session.update({
            where: { id: row.id },
            data: { revokedAt: new Date() },
          });
        });
      }
    }
  }
  await clearCookie();
}

async function readCookieFromRequest(): Promise<string | undefined> {
  try {
    const { cookies } = await import("next/headers");
    return (await cookies()).get(SESSION_COOKIE)?.value;
  } catch {
    return undefined;
  }
}
