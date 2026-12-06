import { withTenant, type TenantClient } from "@/lib/db/tenant-context";
import type { MemberPrincipal } from "@/lib/db/member";
import { memberCookie, memberCookiesOverridden } from "@/lib/db/member";
import { ENROL_REFUSED, PIN_REFUSED, normaliseAccessCode, pinProblem } from "@/lib/member-access";
import {
  MEMBER_COOKIE_PATH,
  MEMBER_DEVICE_COOKIE,
  MEMBER_DEVICE_TTL_MS,
  MEMBER_SESSION_COOKIE,
  MEMBER_SESSION_TTL_MS,
  memberCookieOptions,
} from "./cookie";
import { PIN_END_AFTER, signInHeld, type FailedAttempt } from "./lockout";
import { dummyPasswordHash, hashPassword, verifyPassword } from "./password";
import { hashToken, newMemberToken, readMemberToken, signMemberCookie } from "./token";
import { lookupMemberAccessCode, lookupMemberDevice, lookupMemberSession, type MemberDeviceRow } from "./lookups";
import { recordForMember, recordRefusal } from "./member-audit";
import { parlourDayOf } from "@/lib/parlour-time";
import { cappedAtTrialClose, trialEndedLine, trialEndsOnDay, trialHasEnded } from "@/lib/trial/ended";

/**
 * A member enrolling their phone with the office's code, and signing in on it
 * with their PIN. No UI lives here.
 *
 * All of it runs as app_user inside the parlour the lookup named, the way
 * staff login() does, and none of it as app_member: the member role holds
 * nothing on the code, phone and session tables, so a member's own pages
 * cannot read a PIN hash or a token hash even by mistake. member-push.ts is
 * the other code that acts for a member as app_user, for the same reason:
 * a phone's notification permission holds its push address.
 *
 * WHAT IS RECORDED
 *
 * A code or phone that exists nowhere has no parlour, so nothing is written
 * for it: the same rule, and the same reason, as an unknown email. Its
 * protection is the code's sixty bits and the phone token's 256. Everything
 * else is recorded in that parlour as the member it names: a used, withdrawn
 * or expired code, a code another phone claimed first, a wrong PIN, a held
 * PIN, a PIN tried on a phone that was ended, an enrolment and each sign-in.
 *
 * Every refusal reads the same to the person holding the phone, apart from a
 * phone the office has ended, which says so: whoever holds that phone's
 * signed cookie learns nothing they could not guess, and needs to know to
 * ask for a new code.
 */

export class MemberAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemberAuthError";
  }
}

/** The phone was enrolled once and the office (or a newer code) has ended it. */
export const PHONE_ENDED =
  "This phone is no longer set up for your cover. The parlour can give you a new code.";

const enrolContext = { purpose: "member enrols a phone", route: "/my/enrol" };
const signInContext = { purpose: "member signs in", route: "/my/sign-in" };

/**
 * A trial parlour's end date, and whether it has passed: null for any
 * parlour that is not a trial. From the day after the end date a phone in
 * a trial neither enrols nor signs in, as staff do not (login.ts), and a
 * session opened on the last day ends with it. Read in the transaction
 * that would open the session, so an `extend` written a moment earlier
 * counts.
 */
async function trialEndIn(tx: TenantClient, tenantId: string, now: Date): Promise<{ endsOn: string; ended: boolean } | null> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { kind: true, trialEndsOn: true } });
  const endsOn = trialEndsOnDay(tenant?.trialEndsOn ?? null);
  if (tenant?.kind !== "TRIAL" || endsOn === null) return null;
  return { endsOn, ended: trialHasEnded(endsOn, parlourDayOf(now)) };
}

async function setMemberCookie(name: string, value: string, expiresAt: Date): Promise<void> {
  if (memberCookiesOverridden()) return;
  try {
    const { cookies } = await import("next/headers");
    (await cookies()).set(name, value, memberCookieOptions(expiresAt));
  } catch {
    // Tests and scripts have no request store; they get the values back.
  }
}

async function deleteMemberCookie(name: string): Promise<void> {
  if (memberCookiesOverridden()) return;
  try {
    const { cookies } = await import("next/headers");
    // With the path: a cookie set on /my is only deleted on /my.
    (await cookies()).delete({ name, path: MEMBER_COOKIE_PATH });
  } catch {
    // Same as setMemberCookie.
  }
}

/**
 * Opens a session on an enrolled phone, ending any other session the member
 * had open. Inside the caller's transaction.
 */
async function openSession(
  tx: TenantClient,
  device: { id: string; tenantId: string; memberId: string },
  context: { purpose: string; route: string },
  now: Date,
  trialEndsOn: string | null,
): Promise<{ sessionId: string; cookie: string; expiresAt: Date }> {
  const fresh = newMemberToken(MEMBER_SESSION_TTL_MS, now);
  const issued = { ...fresh, expiresAt: cappedAtTrialClose(fresh.expiresAt, trialEndsOn) };
  await tx.memberSession.updateMany({
    where: { memberId: device.memberId, revokedAt: null },
    data: { revokedAt: now },
  });
  const session = await tx.memberSession.create({
    data: {
      tenantId: device.tenantId,
      memberId: device.memberId,
      deviceId: device.id,
      tokenHash: issued.tokenHash,
      createdAt: now,
      expiresAt: issued.expiresAt,
    },
  });
  await recordForMember(tx, device.tenantId, device.memberId, context, {
    action: "LOGIN",
    entity: "MemberSession",
    entityId: session.id,
  });
  const cookie = await signMemberCookie(issued.token, issued.expiresAt, "fs:member-session");
  return { sessionId: session.id, cookie, expiresAt: issued.expiresAt };
}

export type MemberSignedIn = {
  member: MemberPrincipal;
  /** Returned so tests can present them; in a request they are already set. */
  sessionCookie: string;
  deviceCookie?: string;
};

/**
 * The code from the office, and the PIN the member chose, enrol this phone.
 *
 * A new enrolment ends every phone the member had before, and its sessions.
 * That is also how a forgotten PIN is put right: at the office, which can see
 * who is asking, with a new code.
 */
export async function enrolWithCode(
  typedCode: string,
  pin: string,
  /** The moment of the attempt. Only tests pass one. */
  now: Date = new Date(),
): Promise<MemberSignedIn> {
  const problem = pinProblem(pin);
  if (problem) throw new MemberAuthError(problem);

  const code = normaliseAccessCode(typedCode);
  const row = code ? await lookupMemberAccessCode(hashToken(code)) : null;
  if (!row) throw new MemberAuthError(ENROL_REFUSED);

  const reason = row.usedAt
    ? "used"
    : row.revokedAt
      ? "withdrawn"
      : row.expiresAt.getTime() <= now.getTime()
        ? "expired"
        : null;
  if (reason) {
    await recordRefusal(row.tenantId, row.memberId, enrolContext, {
      action: "LOGIN_FAILED",
      entity: "MemberAccessCode",
      entityId: row.id,
      meta: { reason },
    });
    throw new MemberAuthError(ENROL_REFUSED);
  }

  // Before the transaction: argon2 takes a while, and a pooled connection
  // should not wait on it.
  const pinHash = await hashPassword(pin);
  const device = newMemberToken(MEMBER_DEVICE_TTL_MS, now);

  const opened = await withTenant(row.tenantId, async (tx) => {
    // Before the code is claimed, so a phone refused for a trial that has
    // ended leaves the code as it was. The code's holder was given it by
    // the office, so they are told why.
    const trial = await trialEndIn(tx, row.tenantId, now);
    if (trial?.ended) return { kind: "trialEnded" as const, endsOn: trial.endsOn };

    // The code is claimed here, at the moment of writing, not on the word
    // of the lookup a moment ago. Two phones racing with one code: one of
    // them finds nothing left to claim. MemberDevice_accessCodeId_key
    // refuses the second phone again if this ever stops being true.
    const claimed = await tx.memberAccessCode.updateMany({
      where: {
        id: row.id,
        usedAt: null,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) return null;

    await tx.memberSession.updateMany({
      where: { memberId: row.memberId, revokedAt: null },
      data: { revokedAt: now },
    });
    const ended = await tx.memberDevice.updateMany({
      where: { memberId: row.memberId, revokedAt: null },
      data: { revokedAt: now },
    });
    const created = await tx.memberDevice.create({
      data: {
        tenantId: row.tenantId,
        memberId: row.memberId,
        accessCodeId: row.id,
        tokenHash: device.tokenHash,
        pinHash,
        enrolledAt: now,
        expiresAt: device.expiresAt,
      },
    });
    await recordForMember(tx, row.tenantId, row.memberId, enrolContext, {
      action: "UPDATE",
      entity: "MemberAccessCode",
      entityId: row.id,
      meta: { used: true },
    });
    await recordForMember(tx, row.tenantId, row.memberId, enrolContext, {
      action: "CREATE",
      entity: "MemberDevice",
      entityId: created.id,
      meta: { endedEarlierPhones: ended.count },
    });
    const session = await openSession(tx, created, enrolContext, now, trial?.endsOn ?? null);
    return { kind: "opened" as const, deviceId: created.id, ...session };
  });

  if (opened?.kind === "trialEnded") {
    await recordRefusal(row.tenantId, row.memberId, enrolContext, {
      action: "LOGIN_FAILED",
      entity: "MemberAccessCode",
      entityId: row.id,
      meta: { reason: "trialEnded" },
    });
    throw new MemberAuthError(trialEndedLine(opened.endsOn));
  }

  if (!opened) {
    // Another phone claimed the code between the lookup and the claim, or
    // the office withdrew it. Nothing was written above, so the refusal is
    // written here, on its own.
    await recordRefusal(row.tenantId, row.memberId, enrolContext, {
      action: "LOGIN_FAILED",
      entity: "MemberAccessCode",
      entityId: row.id,
      meta: { reason: "claimed" },
    });
    throw new MemberAuthError(ENROL_REFUSED);
  }

  const deviceCookie = await signMemberCookie(device.token, device.expiresAt, "fs:member-device");
  await setMemberCookie(MEMBER_DEVICE_COOKIE, deviceCookie, device.expiresAt);
  await setMemberCookie(MEMBER_SESSION_COOKIE, opened.cookie, opened.expiresAt);

  return {
    member: {
      tenantId: row.tenantId,
      memberId: row.memberId,
      deviceId: opened.deviceId,
      sessionId: opened.sessionId,
    },
    sessionCookie: opened.cookie,
    deviceCookie,
  };
}

/** The enrolled phone this request comes from, if its cookie is good. */
async function phoneFromCookie(): Promise<MemberDeviceRow | null> {
  const cookie = await memberCookie("device");
  if (!cookie) return null;
  const token = await readMemberToken(cookie, "fs:member-device");
  if (!token) return null;
  return lookupMemberDevice(hashToken(token));
}

function phoneEnded(device: { revokedAt: Date | null; expiresAt: Date }, now: Date): boolean {
  return device.revokedAt !== null || device.expiresAt.getTime() <= now.getTime();
}

/**
 * Where this phone's PIN stands, worked out from the trail as staff
 * sign-in's hold is (lockout.ts). Counted per phone, because the PIN is the
 * phone's. A sign-in that worked forgives what came before it.
 *
 * `held`: five wrong PINs inside the window. `spent`: wrong PINs since the
 * last good sign-in, however long ago, which ends the phone at
 * PIN_END_AFTER.
 */
async function pinStanding(
  tx: TenantClient,
  device: MemberDeviceRow,
  now: Date,
): Promise<{ held: boolean; spent: number }> {
  const cleared = await tx.auditLog.findFirst({
    where: { action: "LOGIN", entity: "MemberSession", actorMemberId: device.memberId },
    orderBy: { at: "desc" },
    select: { at: true },
  });
  const rows = await tx.auditLog.findMany({
    where: {
      action: "LOGIN_FAILED",
      entity: "MemberDevice",
      entityId: device.id,
      ...(cleared ? { at: { gt: cleared.at } } : {}),
    },
    select: { at: true, meta: true },
  });
  const failures: FailedAttempt[] = rows.map((row) => {
    const meta = typeof row.meta === "object" && row.meta !== null && !Array.isArray(row.meta) ? row.meta : {};
    return { at: row.at, held: meta.held === true || meta.busy === true };
  });
  return {
    held: signInHeld({ failures, clearedAt: cleared?.at ?? null, now }),
    spent: failures.filter((attempt) => !attempt.held).length,
  };
}

type PinOutcome =
  | { kind: "busy" }
  | { kind: "ended" }
  | { kind: "refused" }
  | { kind: "trialEnded"; endsOn: string }
  | { kind: "signed-in"; sessionId: string; cookie: string; expiresAt: Date };

/** The PIN, on a phone that was enrolled with a code. */
export async function signInWithPin(pin: string, now: Date = new Date()): Promise<MemberSignedIn> {
  const device = await phoneFromCookie();
  if (!device) {
    // An argon2 verify's time, as every other refusal takes.
    await verifyPassword(await dummyPasswordHash(), pin);
    throw new MemberAuthError(PIN_REFUSED);
  }

  // Everything from reading the hold to writing what this attempt came to
  // happens under one lock on the phone's row. The hold is counted from the
  // trail, and the count and the write that adds to it are two statements:
  // without the lock, forty wrong PINs sent at once each counted the same
  // failures before any of them was written, and none was held. SKIP LOCKED
  // refuses a second attempt at once instead of keeping a connection
  // waiting through the first one's argon2. That attempt is recorded and,
  // since no PIN was checked for it, not counted. The verify runs inside the
  // transaction for the same reason, and holds one connection per phone.
  const outcome = await withTenant(device.tenantId, async (tx): Promise<PinOutcome> => {
    const locked = await tx.$queryRaw<{ pinHash: string; revokedAt: Date | null; expiresAt: Date }[]>`
      SELECT "pinHash", "revokedAt", "expiresAt" FROM "MemberDevice"
      WHERE id = ${device.id}::uuid
      FOR UPDATE SKIP LOCKED`;
    const phone = locked[0];
    if (!phone) return { kind: "busy" };

    if (phoneEnded(phone, now)) {
      // Worth finding later: a phone the office ended because it was lost
      // or stolen, still being tried.
      await recordForMember(tx, device.tenantId, device.memberId, signInContext, {
        action: "LOGIN_FAILED",
        entity: "MemberDevice",
        entityId: device.id,
        meta: { held: true, reason: "ended" },
      });
      return { kind: "ended" };
    }

    const standing = await pinStanding(tx, device, now);
    // Verified even when held, so a held phone takes a check's time too.
    const pinOk = await verifyPassword(phone.pinHash, pin);

    if (standing.held || !pinOk) {
      await recordForMember(tx, device.tenantId, device.memberId, signInContext, {
        action: "LOGIN_FAILED",
        entity: "MemberDevice",
        entityId: device.id,
        // Marked so the hold does not count its own refusals. See lockout.ts.
        ...(standing.held ? { meta: { held: true } } : {}),
      });
      if (!standing.held && standing.spent + 1 >= PIN_END_AFTER) {
        await tx.memberSession.updateMany({
          where: { deviceId: device.id, revokedAt: null },
          data: { revokedAt: now },
        });
        await tx.memberDevice.update({ where: { id: device.id }, data: { revokedAt: now } });
        await recordForMember(tx, device.tenantId, device.memberId, signInContext, {
          action: "UPDATE",
          entity: "MemberDevice",
          entityId: device.id,
          meta: { access: "ended", reason: "wrong PINs", wrongPins: standing.spent + 1 },
        });
        return { kind: "ended" };
      }
      return { kind: "refused" };
    }

    // Only after the right PIN, as staff sign-in tells only the right
    // password that a trial has ended. Marked held, so it is not counted
    // towards ending the phone: the PIN was right.
    const trial = await trialEndIn(tx, device.tenantId, now);
    if (trial?.ended) {
      await recordForMember(tx, device.tenantId, device.memberId, signInContext, {
        action: "LOGIN_FAILED",
        entity: "MemberDevice",
        entityId: device.id,
        meta: { held: true, reason: "trialEnded" },
      });
      return { kind: "trialEnded", endsOn: trial.endsOn };
    }

    return { kind: "signed-in", ...(await openSession(tx, device, signInContext, now, trial?.endsOn ?? null)) };
  });

  if (outcome.kind === "busy") {
    await recordRefusal(device.tenantId, device.memberId, signInContext, {
      action: "LOGIN_FAILED",
      entity: "MemberDevice",
      entityId: device.id,
      meta: { busy: true },
    });
    throw new MemberAuthError(PIN_REFUSED);
  }
  if (outcome.kind === "ended") throw new MemberAuthError(PHONE_ENDED);
  if (outcome.kind === "refused") throw new MemberAuthError(PIN_REFUSED);
  if (outcome.kind === "trialEnded") throw new MemberAuthError(trialEndedLine(outcome.endsOn));

  await setMemberCookie(MEMBER_SESSION_COOKIE, outcome.cookie, outcome.expiresAt);

  return {
    member: {
      tenantId: device.tenantId,
      memberId: device.memberId,
      deviceId: device.id,
      sessionId: outcome.sessionId,
    },
    sessionCookie: outcome.cookie,
  };
}

/**
 * Ends this session. The phone stays enrolled, so the next visit asks for
 * the PIN and not for a new code.
 */
export async function signOutMember(now: Date = new Date()): Promise<void> {
  const cookie = await memberCookie("session");
  const token = cookie ? await readMemberToken(cookie, "fs:member-session") : null;
  const row = token ? await lookupMemberSession(hashToken(token)) : null;
  if (row && !row.revokedAt) {
    await withTenant(row.tenantId, async (tx) => {
      await tx.memberSession.updateMany({
        where: { id: row.id, revokedAt: null },
        data: { revokedAt: now },
      });
    });
  }
  await deleteMemberCookie(MEMBER_SESSION_COOKIE);
}

/**
 * What the sign-in page needs to know about this phone, and no more: whether
 * it is enrolled, and the parlour's name for the top of the page. Never the
 * member's name: a family phone is passed around, and the name is behind the
 * PIN.
 */
export type PhoneState =
  | { kind: "not-enrolled" }
  | { kind: "ended" }
  | { kind: "enrolled"; parlourName: string };

export async function phoneState(now: Date = new Date()): Promise<PhoneState> {
  const device = await phoneFromCookie();
  if (!device) return { kind: "not-enrolled" };
  if (phoneEnded(device, now)) return { kind: "ended" };
  const parlourName = await withTenant(device.tenantId, async (tx) => {
    const branding = await tx.tenantBranding.findUnique({
      where: { tenantId: device.tenantId },
      select: { legalName: true },
    });
    if (branding) return branding.legalName;
    const tenant = await tx.tenant.findUnique({ where: { id: device.tenantId }, select: { name: true } });
    return tenant?.name ?? "";
  });
  return { kind: "enrolled", parlourName };
}

/**
 * How the parlour this phone is enrolled with looks: the colour its owner
 * chose for the website, and whether it has a logo (by the logo's hash).
 * Both are about the parlour, not a person, and are read inside its own
 * context exactly as phoneState reads its name. Null when the phone is not
 * enrolled with anybody, or is no longer.
 */
export type PhoneParlourLook = {
  theme: string | null;
  logoSha256: string | null;
  /** Whether the parlour is live: a language not yet checked is offered only where it is not (member-language.ts). */
  kind: "LIVE" | "DEMO" | "TRIAL" | null;
};

export async function phoneParlourLook(now: Date = new Date()): Promise<PhoneParlourLook | null> {
  const device = await phoneFromCookie();
  if (!device || phoneEnded(device, now)) return null;
  return withTenant(device.tenantId, async (tx) => {
    const [page, logo, tenant] = await Promise.all([
      tx.parlourSitePage.findUnique({ where: { tenantId: device.tenantId }, select: { theme: true } }),
      tx.tenantLogo.findUnique({ where: { tenantId: device.tenantId }, select: { sha256: true } }),
      tx.tenant.findUnique({ where: { id: device.tenantId }, select: { kind: true } }),
    ]);
    return { theme: page?.theme ?? null, logoSha256: logo?.sha256 ?? null, kind: tenant?.kind ?? null };
  });
}

/** The logo of the parlour this phone is enrolled with, for /my/logo. */
export async function phoneParlourLogo(now: Date = new Date()): Promise<{ data: Uint8Array; sha256: string } | null> {
  const device = await phoneFromCookie();
  if (!device || phoneEnded(device, now)) return null;
  return withTenant(device.tenantId, (tx) =>
    tx.tenantLogo.findUnique({ where: { tenantId: device.tenantId }, select: { data: true, sha256: true } }),
  );
}
