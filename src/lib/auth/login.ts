import { withActor } from "@/lib/db/dal";
import type { TenantClient } from "@/lib/db/tenant-context";
import type { Actor } from "@/lib/db/actor";
import type { TenantKind } from "@/generated/prisma/client";
import { SESSION_COOKIE, sessionCookieOptions } from "./cookie";
import { LOCK_WINDOW_MS, signInHeld } from "./lockout";
import { dummyPasswordHash, verifyPassword } from "./password";
import { hashToken, newSessionToken, readSessionToken, signSessionCookie } from "./token";
import { lookupSessionForAuth, lookupUserForLogin } from "./lookups";
import { parlourDayOf } from "@/lib/parlour-time";
import { cappedAtTrialClose, trialEndedLine, trialEndsOnDay, trialHasEnded } from "@/lib/trial/ended";
import { matchingStep } from "./totp";
import {
  hashRecoveryCode,
  newRecoveryCodes,
  openSecret,
  PENDING_COOKIE,
  pendingCookieOptions,
  readPending,
  recoveryCodeShape,
  SECOND_STEP_EXPIRED,
  SECOND_STEP_OPEN_FAILED,
  SECOND_STEP_SET_UP_STALE,
  SECOND_STEP_SET_UP_WRONG,
  SECOND_STEP_WRONG,
  secondStepRequired,
  signPending,
} from "./second-step";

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

/**
 * The password was right and this person has a second step to pass: no
 * session yet. The half cookie is set (second-step.ts); the caller sends
 * them to `path`. Either they have the step on and type a code, or they
 * are an owner or admin in a live parlour with none yet and set the app up
 * (`setUp`). `pendingValue` is that cookie's value, for tests and scripts
 * that have no cookie store.
 */
export class SecondStepNeeded extends Error {
  readonly path: "/login/second-step" | "/login/second-step/set-up";
  constructor(
    readonly pendingValue: string,
    readonly setUp = false,
  ) {
    super(setUp ? "Set up an authenticator app to finish signing in." : "Type the code from your authenticator app.");
    this.name = "SecondStepNeeded";
    this.path = setUp ? "/login/second-step/set-up" : "/login/second-step";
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

async function setPendingCookie(value: string, expiresAt: Date): Promise<void> {
  try {
    const { cookies } = await import("next/headers");
    (await cookies()).set(PENDING_COOKIE, value, pendingCookieOptions(expiresAt));
  } catch {
    // As setCookie: outside a request the caller has the value.
  }
}

async function clearPendingCookie(): Promise<void> {
  try {
    const { cookies } = await import("next/headers");
    (await cookies()).delete({ name: PENDING_COOKIE, path: "/login" });
  } catch {
    // Nothing to clear outside a Next request.
  }
}

async function readPendingFromRequest(): Promise<string | undefined> {
  try {
    const { cookies } = await import("next/headers");
    return (await cookies()).get(PENDING_COOKIE)?.value;
  } catch {
    return undefined;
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
async function writeLoginFailed(
  tx: TenantClient,
  actor: Actor,
  failure: LoginFailure,
  /** Set when it was the authenticator code that failed, not the password. Still counted. */
  secondStep = false,
): Promise<void> {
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
      ...(failure === "wrong" ? (secondStep ? { meta: { secondStep: true } } : {}) : { meta: { [failure]: true, ...(secondStep ? { secondStep: true } : {}) } }),
    },
  });
}

async function recordLoginFailed(actor: Actor, failure: LoginFailure, secondStep = false): Promise<void> {
  await withActor(actor, loginContext, (dal) => writeLoginFailed(dal.unaudited, actor, failure, secondStep));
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
  let parlour = "";
  const outcome = await withActor(person, loginContext, async (dal): Promise<"busy" | "refused" | "ok" | "second-step" | "set-up"> => {
    const tx = dal.unaudited;
    const locked = await tx.$queryRaw<{ id: string; secondStepSince: Date | null; kind: TenantKind; name: string }[]>`
      SELECT u.id, u."secondStepSince", t.kind, t.name
      FROM "User" u JOIN "Tenant" t ON t.id = u."tenantId"
      WHERE u.id = ${user.id}::uuid FOR UPDATE OF u SKIP LOCKED`;
    if (locked.length === 0) return "busy";
    const held = await heldIn(tx, person, now);
    // Verified whether or not the account is held, so a held account
    // answers in the same time as any other wrong password.
    const passwordOk = await verifyPassword(hash, password);
    if (!passwordOk || user.disabledAt || held) {
      await writeLoginFailed(tx, person, held ? "held" : "wrong");
      return "refused";
    }
    // Read under the same lock as the password, so the answer cannot change
    // between the check and the session (second-step.ts). An owner or admin
    // in a live parlour with no step yet sets one up before any session.
    parlour = locked[0].name;
    if (locked[0].secondStepSince) return "second-step";
    return secondStepRequired(locked[0].kind, user.role) ? "set-up" : "ok";
  });

  if (outcome === "busy" || outcome === "refused") {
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
  if (outcome === "second-step" || outcome === "set-up") {
    const setUp = outcome === "set-up";
    const pending = await signPending(
      { userId: actor.userId, tenantId: actor.tenantId, email: actor.email, role: actor.role, ...(setUp ? { parlour } : {}) },
      now,
      setUp ? "set-up" : "code",
    );
    await setPendingCookie(pending.value, pending.expiresAt);
    throw new SecondStepNeeded(pending.value, setUp);
  }
  return openSession(actor, trial?.endsOn ?? null);
}

/**
 * A new session for a person who has passed every step: the old ones
 * revoked, the LOGIN row written, the cookie set.
 */
async function openSession(
  actor: Actor,
  trialEndsOn: string | null,
  meta?: Record<string, string>,
): Promise<{ actor: Actor; cookieValue: string }> {
  const fresh = newSessionToken();
  const issued = { ...fresh, expiresAt: cappedAtTrialClose(fresh.expiresAt, trialEndsOn) };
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
        ...(meta ? { meta } : {}),
      },
    });
  });

  await setCookie(cookieValue, issued.expiresAt);
  return { actor, cookieValue };
}

/**
 * The second step: the code from the authenticator app, or a recovery
 * code, for the person the half cookie names. The same lock, hold and
 * trail as the password (above); a wrong code is a LOGIN_FAILED that the
 * hold counts. A code is taken once.
 */
export async function completeSecondStep(
  typed: string,
  /** The half cookie's value. Read from the request when not given. */
  pendingValue?: string,
  /** The moment of the attempt. Only tests pass one. */
  now: Date = new Date(),
): Promise<{ actor: Actor; cookieValue: string }> {
  const pending = await readPending(pendingValue ?? (await readPendingFromRequest()), now);
  if (!pending) throw new AuthError(SECOND_STEP_EXPIRED);
  const person: Actor = { userId: pending.userId, tenantId: pending.tenantId, email: pending.email, role: pending.role };

  const outcome = await withActor(
    person,
    { purpose: "staff login, second step", route: "/login/second-step" },
    async (dal): Promise<"busy" | "refused" | "unreadable" | "code" | "recovery"> => {
      const tx = dal.unaudited;
      const locked = await tx.$queryRaw<
        {
          disabledAt: Date | null;
          role: Actor["role"];
          secondStepSecret: string | null;
          secondStepLastStep: bigint | null;
          secondStepRecovery: string[];
        }[]
      >`
        SELECT "disabledAt", role, "secondStepSecret", "secondStepLastStep", "secondStepRecovery"
        FROM "User" WHERE id = ${person.userId}::uuid FOR UPDATE SKIP LOCKED`;
      if (locked.length === 0) return "busy";
      const row = locked[0];
      const held = await heldIn(tx, person, now);
      // The level is read again: somebody made staff since the password was
      // typed signs in as staff, not as the admin the half cookie names.
      if (held || row.disabledAt || row.role !== person.role || !row.secondStepSecret) {
        await writeLoginFailed(tx, person, held ? "held" : "wrong", true);
        return "refused";
      }
      const shape = recoveryCodeShape(typed);
      if (shape) {
        const hash = hashRecoveryCode(shape);
        if (row.secondStepRecovery.includes(hash)) {
          await tx.user.update({
            where: { id: person.userId },
            data: { secondStepRecovery: row.secondStepRecovery.filter((kept) => kept !== hash) },
          });
          return "recovery";
        }
        await writeLoginFailed(tx, person, "wrong", true);
        return "refused";
      }
      const secretBase32 = openSecret(person.userId, row.secondStepSecret);
      if (!secretBase32) {
        await writeLoginFailed(tx, person, "wrong", true);
        return "unreadable";
      }
      const last = row.secondStepLastStep === null ? null : Number(row.secondStepLastStep);
      const step = matchingStep(secretBase32, typed, now, last);
      if (step === null) {
        await writeLoginFailed(tx, person, "wrong", true);
        return "refused";
      }
      await tx.user.update({ where: { id: person.userId }, data: { secondStepLastStep: BigInt(step) } });
      return "code";
    },
  );

  if (outcome === "busy") {
    await recordLoginFailed(person, "busy", true);
    throw new AuthError(SECOND_STEP_WRONG);
  }
  if (outcome === "unreadable") throw new AuthError(SECOND_STEP_OPEN_FAILED);
  if (outcome === "refused") throw new AuthError(SECOND_STEP_WRONG);

  const trial = await trialEndFor(person, now);
  if (trial?.ended) {
    await recordLoginFailed(person, "trialEnded", true);
    throw new AuthError(trialEndedLine(trial.endsOn));
  }
  const opened = await openSession(person, trial?.endsOn ?? null, { secondStep: outcome });
  await clearPendingCookie();
  return opened;
}

/**
 * Setting the app up at sign-in: an owner or admin in a live parlour who
 * has no second step yet, holding a set-up half cookie. `sealed` is the
 * secret the set-up page made for this person (second-step.ts, bound to
 * their id); `typed` is the app's first code, which proves the app holds
 * it. On success the step is on, the recovery codes are handed back to be
 * shown once, and the session opens.
 *
 * Under the same lock and hold as the password. A wrong code is a
 * LOGIN_FAILED the hold counts, as at the code page: without that, the set
 * up page would be a door where codes could be tried without limit.
 */
export async function completeSecondStepSetUp(
  sealed: string,
  typed: string,
  /** The half cookie's value. Read from the request when not given. */
  pendingValue?: string,
  /** The moment of the attempt. Only tests pass one. */
  now: Date = new Date(),
): Promise<{ actor: Actor; cookieValue: string; recovery: string[] }> {
  const pending = await readPending(pendingValue ?? (await readPendingFromRequest()), now, "set-up");
  if (!pending) throw new AuthError(SECOND_STEP_EXPIRED);
  const person: Actor = { userId: pending.userId, tenantId: pending.tenantId, email: pending.email, role: pending.role };
  const context = { purpose: "staff login, second step set up", route: "/login/second-step/set-up" };

  const outcome = await withActor(person, context, async (dal): Promise<"busy" | "refused" | "stale" | string[]> => {
    const tx = dal.unaudited;
    const locked = await tx.$queryRaw<
      { disabledAt: Date | null; role: Actor["role"]; secondStepSince: Date | null; kind: TenantKind }[]
    >`
      SELECT u."disabledAt", u.role, u."secondStepSince", t.kind
      FROM "User" u JOIN "Tenant" t ON t.id = u."tenantId"
      WHERE u.id = ${person.userId}::uuid FOR UPDATE OF u SKIP LOCKED`;
    if (locked.length === 0) return "busy";
    const row = locked[0];
    const held = await heldIn(tx, person, now);
    // As at the code page: the level is read again, and somebody disabled
    // or held since the password gets nothing.
    if (held || row.disabledAt || row.role !== person.role) {
      await writeLoginFailed(tx, person, held ? "held" : "wrong", true);
      return "refused";
    }
    // Set up already, in another window or by a second tab of this one: a
    // second set-up must not replace the app the first one proved.
    if (row.secondStepSince || !secondStepRequired(row.kind, row.role)) return "stale";
    const secretBase32 = openSecret(person.userId, sealed);
    if (!secretBase32) return "stale";
    const step = matchingStep(secretBase32, typed, now, null);
    if (step === null) {
      await writeLoginFailed(tx, person, "wrong", true);
      return "refused";
    }
    const codes = newRecoveryCodes();
    await tx.user.update({
      where: { id: person.userId },
      data: {
        secondStepSecret: sealed,
        secondStepSince: now,
        secondStepLastStep: BigInt(step),
        secondStepRecovery: codes.map(hashRecoveryCode),
      },
    });
    await tx.auditLog.create({
      data: {
        tenantId: person.tenantId,
        actorId: person.userId,
        actorEmail: person.email,
        action: "UPDATE",
        entity: "User",
        entityId: person.userId,
        route: context.route,
        purpose: context.purpose,
        meta: { secondStep: "on", atSignIn: true },
      },
    });
    return codes;
  });

  if (outcome === "busy") {
    await recordLoginFailed(person, "busy", true);
    throw new AuthError(SECOND_STEP_SET_UP_WRONG);
  }
  if (outcome === "stale") throw new AuthError(SECOND_STEP_SET_UP_STALE);
  if (outcome === "refused") throw new AuthError(SECOND_STEP_SET_UP_WRONG);

  // A live parlour is never a trial, but the check costs one read and keeps
  // every door the same.
  const trial = await trialEndFor(person, now);
  if (trial?.ended) {
    await recordLoginFailed(person, "trialEnded", true);
    throw new AuthError(trialEndedLine(trial.endsOn));
  }
  // The half cookie is left to run out rather than cleared here: the page
  // re-renders after this action, and the recovery codes are still on it.
  // It opens nothing now: the step is on, so a second set-up is "stale".
  const opened = await openSession(person, trial?.endsOn ?? null, { secondStep: "set-up" });
  return { ...opened, recovery: outcome };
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
