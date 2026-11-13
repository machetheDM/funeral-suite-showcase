import { withActor } from "@/lib/db/dal";
import type { TenantClient } from "@/lib/db/tenant-context";
import type { Actor } from "@/lib/db/actor";
import { SESSION_COOKIE, sessionCookieOptions } from "./cookie";
import { LOCK_WINDOW_MS, signInHeld } from "./lockout";
import { dummyPasswordHash, verifyPassword } from "./password";
import { hashToken, newSessionToken, readSessionToken, signSessionCookie } from "./token";
import { lookupSessionForAuth, lookupUserForLogin } from "./lookups";
import { parlourDayOf } from "@/lib/parlour-time";
import { cappedAtTrialClose, trialEndedLine, trialEndsOnDay, trialHasEnded } from "@/lib/trial/ended";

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
 *
 * One refusal says why: the right password to a trial parlour after its end
 * date. It is said only once the password is right, so it tells nobody
 * anything they did not already know, and a person who was given that
 * password learns the trial is over rather than that they mistyped.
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

type LoginFailure = "wrong" | "held" | "busy" | "trialEnded";

/**
 * One LOGIN_FAILED row in this person's parlour. Only "wrong" is a password
 * that was checked and failed; the others are marked so the hold does not
 * count them (lockout.ts).
 */
async function writeLoginFailed(tx: TenantClient, actor: Actor, failure: LoginFailure): Promise<void> {
  await tx.auditLog.create({
    data: {
      tenantId: actor.tenantId,
      actorId: actor.userId,
      actorEmail: actor.email,
      action: "LOGIN_FAILED",
      entity: "User",
      entityId: actor.userId,
      route: loginContext.route,
      purpose: loginContext.purpose,
      // "held": refused by the hold. "busy": refused because another
      // attempt on the same account was being checked, so no password was
      // checked for it. "trialEnded": the right password, refused because
      // the trial is over; not a guess, so a trial extended after a few
      // tries must not then hold its owner out.
      ...(failure === "wrong" ? {} : { meta: { [failure]: true } }),
    },
  });
}

async function recordLoginFailed(actor: Actor, failure: LoginFailure): Promise<void> {
  await withActor(actor, loginContext, (dal) => writeLoginFailed(dal.unaudited, actor, failure));
}

/**
 * Whether this account's sign-in is held, read from its own audit trail.
 * Inside the user's parlour: the trail is tenant-scoped, and by now the
 * lookup has said which parlour that is.
 */
async function heldIn(tx: TenantClient, actor: Actor, now: Date): Promise<boolean> {
  const failures = await tx.auditLog.findMany({
    where: {
      action: "LOGIN_FAILED",
      entityId: actor.userId,
      at: { gt: new Date(now.getTime() - LOCK_WINDOW_MS) },
    },
    select: { at: true, meta: true },
  });
  // A sign-in that worked, or the owner setting this person's password or
  // allowing their sign-in again. Either puts the account back in good
  // standing, and gives a locked-out colleague a way back in that does not
  // mean waiting.
  const cleared = await tx.auditLog.findFirst({
    where: {
      OR: [
        { action: "LOGIN", actorId: actor.userId },
        { action: "UPDATE", entity: "User", entityId: actor.userId },
      ],
    },
    orderBy: { at: "desc" },
    select: { at: true },
  });
  const marked = (meta: unknown, key: Exclude<LoginFailure, "wrong">) =>
    typeof meta === "object" && meta !== null && key in meta && (meta as Record<string, unknown>)[key] === true;
  return signInHeld({
    failures: failures.map((row) => ({
      at: row.at,
      held: marked(row.meta, "held") || marked(row.meta, "busy") || marked(row.meta, "trialEnded"),
    })),
    clearedAt: cleared?.at ?? null,
    now,
  });
}

/**
 * A trial parlour's end date, and whether it has passed: null for any
 * parlour that is not a trial. Read inside the user's parlour, as the hold
 * is, from the tenant row. Not audited: it is the parlour's own row, not a
 * family's record (app-shell.tsx), and the refusal it leads to is recorded
 * as LOGIN_FAILED.
 */
async function trialEndFor(actor: Actor, now: Date): Promise<{ endsOn: string; ended: boolean } | null> {
  return withActor(actor, loginContext, async (dal) => {
    const tenant = await dal.unaudited.tenant.findUnique({
      where: { id: actor.tenantId },
      select: { kind: true, trialEndsOn: true },
    });
    const endsOn = trialEndsOnDay(tenant?.trialEndsOn ?? null);
    if (tenant?.kind !== "TRIAL" || endsOn === null) return null;
    return { endsOn, ended: trialHasEnded(endsOn, parlourDayOf(now)) };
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
  /** The moment of the attempt. Only tests pass one. */
  now: Date = new Date(),
): Promise<{ actor: Actor; cookieValue: string }> {
  const user = await lookupUserForLogin(email);
  if (!user) {
    // No parlour, so no trail to write to (above). A verify's time, as
    // every other refusal takes.
    await verifyPassword(await dummyPasswordHash(), password);
    throw new AuthError(INVALID_CREDENTIALS);
  }
  const person = actorFromUser(user);
  // An account with no password set yet is checked against the dummy, and
  // so refused in a verify's time like any other.
  const hash = user.passwordHash ?? (await dummyPasswordHash());

  // Everything from reading the hold to writing what this attempt came to
  // happens under one lock on the person's row, as the member's PIN does
  // (member-login.ts). The hold is counted from the trail, and the count
  // and the write that adds to it are two statements: without the lock,
  // twenty wrong passwords sent at once each counted the same failures
  // before any of them was written, and all twenty were checked. SKIP
  // LOCKED refuses a second attempt at once instead of keeping a connection
  // waiting through the first one's argon2; that attempt is recorded and,
  // since no password was checked for it, not counted.
  const outcome = await withActor(person, loginContext, async (dal): Promise<"busy" | "refused" | "ok"> => {
    const tx = dal.unaudited;
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "User" WHERE id = ${user.id}::uuid FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return "busy";
    const held = await heldIn(tx, person, now);
    // Verified whether or not the account is held, so a held account
    // answers in the same time as any other wrong password.
    const passwordOk = await verifyPassword(hash, password);
    if (!passwordOk || user.disabledAt || held) {
      await writeLoginFailed(tx, person, held ? "held" : "wrong");
      return "refused";
    }
    return "ok";
  });

  if (outcome !== "ok") {
    if (outcome === "busy") {
      // Written after the attempt being checked has finished with the row,
      // in its own transaction, and given a verify's time so a busy account
      // does not answer faster than any other.
      await verifyPassword(await dummyPasswordHash(), password);
      await recordLoginFailed(person, "busy");
    }
    // The same words for a wrong password, an unknown email, a disabled
    // account, a held one and a busy one. A different message would say the
    // email is on somebody's book.
    throw new AuthError(INVALID_CREDENTIALS);
  }

  const actor = actorFromUser(user);
  // From the day after a trial's end date nobody signs in. A session opened
  // on or before that day ends with it: without the cap, a sign-in on the
  // last morning ran for the usual seven days, a week past the end date.
  const trial = await trialEndFor(actor, now);
  if (trial?.ended) {
    await recordLoginFailed(actor, "trialEnded");
    throw new AuthError(trialEndedLine(trial.endsOn));
  }
  const fresh = newSessionToken();
  const issued = { ...fresh, expiresAt: cappedAtTrialClose(fresh.expiresAt, trial?.endsOn ?? null) };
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
