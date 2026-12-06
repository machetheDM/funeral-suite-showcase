import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import type { TenantKind, UserRole } from "@/generated/prisma/client";
import { loadEnvOnce } from "@/lib/env";
import { base32Encode, newTotpSecret } from "./totp";

/**
 * The second step at sign-in: a code from an authenticator app, for the
 * owner and admins (docs/PLAN.md; migration 20261117130000).
 *
 * WHO IS ASKED
 *
 * The two levels that can change the book, approve a claim or take a copy
 * of every record: the owner and admins. Anybody who has it on is asked
 * for a code after the right password, and gets no session until the code
 * is right: a stolen password alone no longer opens the parlour.
 *
 * In a live parlour it is required (the owner's decision, 20 November
 * 2026). An owner or admin there who has none yet is taken, after the right
 * password, to set it up, and gets no session until the app's first code
 * is right (login.ts, completeSecondStepSetUp). That includes an admin
 * whose step the owner reset, and somebody who turned theirs off to move
 * it to a new phone. In a trial it stays offered, not required: a trial is
 * looked at for a week by people deciding whether to buy, on made-up
 * families. The showcase never has it (below).
 *
 * And it is checked on every request, not only at sign-in (requireActor,
 * src/lib/db/actor.ts): an owner's or admin's session in a live parlour
 * ends as soon as they have no step, so sessions opened before it was
 * required end at once, and so does the session of an admin the owner
 * resets, or of somebody who stops an old phone to move to a new one.
 *
 * The weak moment is the first sign-in after it became required: whoever
 * has the password then sets up the app. Because every session without it
 * ended, that moment comes once, soon, and most likely to the person who
 * has been using the password. It is in docs/THREAT-MODEL.md.
 *
 * Never on the showcase: its password is published, and a visitor who
 * turned it on would lock every prospect out. The database refuses it
 * there (app_second_step_guard), and this file says so in words first.
 *
 * WHAT HAPPENS BETWEEN THE TWO STEPS
 *
 * The right password gets a short-lived "half" cookie, not a session: a
 * signed token naming the person and their parlour, for ten minutes, kept
 * to /login and marked with its own audience. It opens nothing.
 * readSessionToken refuses any token with an audience, so even renamed it
 * is not a session, and requireActor never reads it.
 *
 * The code is checked under the same lock on the person's row as the
 * password (login.ts), and a wrong code is written as LOGIN_FAILED, so the
 * five-wrong-tries hold covers codes and passwords together. Each code
 * works once (secondStepLastStep). Attempts are also counted by address
 * (address-limit.ts, "second-step").
 *
 * WHAT IS KEPT
 *
 * The app's secret is sealed with AES-256-GCM under a key derived from
 * SESSION_SECRET, bound to the person's id, so a copy of the database alone
 * does not give the codes, and one person's sealed secret cannot be moved
 * onto another. Changing SESSION_SECRET therefore turns everybody's
 * authenticator off in effect: the sealed secrets no longer open. They are
 * then refused, not skipped, and the owner resets an admin's, or uses a
 * recovery code for their own (docs/THREAT-MODEL.md, the second step).
 *
 * Recovery codes: eight, of 80 random bits each, shown once when the step
 * is turned on, kept as SHA-256 hashes, each removed when used. At 80 bits
 * a fast hash is enough: there is nothing to guess from the hash.
 */

/** The levels it is offered to. */
export const SECOND_STEP_ROLES: readonly UserRole[] = ["OWNER", "ADMIN"];

/** Whether this person must have it before they get a session: an owner or admin in a live parlour. */
export function secondStepRequired(kind: TenantKind, role: UserRole): boolean {
  return kind === "LIVE" && SECOND_STEP_ROLES.includes(role);
}

/**
 * What the half cookie lets its holder do next: type a code ("code"), or,
 * in a live parlour with none set up yet, set the app up ("set-up"). A
 * cookie for one is refused by the other.
 */
export type PendingPurpose = "code" | "set-up";

export const PENDING_COOKIE = "fs_second_step";
export const PENDING_COOKIE_PATH = "/login";
export const PENDING_TTL_MS = 10 * 60_000;
const PENDING_AUDIENCE = "second-step";

export const RECOVERY_CODE_COUNT = 8;

export const SECOND_STEP_WRONG = "That code is not right. Type the six digits your app shows now, or a recovery code.";
export const SECOND_STEP_EXPIRED = "That took too long. Sign in with your password again.";
export const SECOND_STEP_NOT_ON_DEMO =
  "The demonstration parlour signs in with a published password, so the second step stays off here.";
export const SECOND_STEP_SET_UP_WRONG = "That code is not right. Type the six digits the app shows now for Parlour Suite.";
export const SECOND_STEP_SET_UP_STALE = "That set-up has expired. Sign in with your password again to start it afresh.";
export const SECOND_STEP_OPEN_FAILED =
  "Your authenticator could not be read. If you are an admin, ask the owner to reset your second step. If you are the owner, use one of your recovery codes.";

function secret(): string {
  loadEnvOnce();
  const value = process.env.SESSION_SECRET;
  if (!value || value.length < 32) throw new Error("SESSION_SECRET is missing or shorter than 32 characters.");
  return value;
}

/** Its own key, derived, so a sealed secret can never be mistaken for a session or a seal elsewhere. */
function sealKey(): Buffer {
  return createHmac("sha256", secret()).update("second step secret seal, version 1").digest();
}

/** The authenticator secret as the database keeps it: bound to one person. */
export function sealSecret(userId: string, secretBase32: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealKey(), iv);
  cipher.setAAD(Buffer.from(userId));
  const body = Buffer.concat([cipher.update(secretBase32, "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

/** The secret back, or null when the seal is not this person's or the key has changed. */
export function openSecret(userId: string, sealed: string): string | null {
  const [version, packed] = sealed.split(".");
  if (version !== "v1" || !packed) return null;
  try {
    const raw = Buffer.from(packed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", sealKey(), raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(userId));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** A secret for a person setting the step up, and its seal to carry through the form until they confirm it. */
export function newSecretFor(userId: string): { secret: string; sealed: string } {
  const value = newTotpSecret();
  return { secret: value, sealed: sealSecret(userId, value) };
}

/** Recovery codes as shown: four groups of four, letters and digits a person can read aloud. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const raw = base32Encode(randomBytes(10));
    return raw.match(/.{4}/g)!.join("-");
  });
}

/** What a typed recovery code is checked as: capitals, no dashes or spaces. Null when it cannot be one. */
export function recoveryCodeShape(typed: string): string | null {
  const clean = typed.toUpperCase().replace(/[\s-]/g, "");
  return /^[A-Z2-7]{16}$/.test(clean) ? clean : null;
}

export function hashRecoveryCode(code: string): string {
  return createHash("sha256").update(recoveryCodeShape(code) ?? code).digest("hex");
}

export type PendingPerson = {
  userId: string;
  tenantId: string;
  email: string;
  role: UserRole;
  /** The parlour's name, for the app's label when setting up. Only on a set-up cookie. */
  parlour?: string;
};

function pendingKey(): Uint8Array {
  return new TextEncoder().encode(secret());
}

export async function signPending(
  person: PendingPerson,
  now: Date = new Date(),
  purpose: PendingPurpose = "code",
): Promise<{ value: string; expiresAt: Date }> {
  const expiresAt = new Date(now.getTime() + PENDING_TTL_MS);
  const value = await new SignJWT({
    u: person.userId,
    t: person.tenantId,
    e: person.email,
    r: person.role,
    p: purpose,
    ...(person.parlour ? { n: person.parlour } : {}),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(PENDING_AUDIENCE)
    .setIssuedAt(Math.floor(now.getTime() / 1000))
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(pendingKey());
  return { value, expiresAt };
}

/**
 * The person halfway through signing in, or null for anything else:
 * expired, forged, a session cookie, or a half cookie for the other purpose.
 */
export async function readPending(
  value: string | undefined,
  now: Date = new Date(),
  purpose: PendingPurpose = "code",
): Promise<PendingPerson | null> {
  if (!value) return null;
  try {
    const { payload } = await jwtVerify(value, pendingKey(), {
      algorithms: ["HS256"],
      audience: PENDING_AUDIENCE,
      currentDate: now,
    });
    const { u, t, e, r, p, n } = payload as Record<string, unknown>;
    if (typeof u !== "string" || typeof t !== "string" || typeof e !== "string" || typeof r !== "string") return null;
    if (p !== purpose) return null;
    if (!SECOND_STEP_ROLES.includes(r as UserRole)) return null;
    return { userId: u, tenantId: t, email: e, role: r as UserRole, ...(typeof n === "string" ? { parlour: n } : {}) };
  } catch {
    return null;
  }
}

export function pendingCookieOptions(expiresAt: Date) {
  return {
    httpOnly: true as const,
    secure: process.env.NODE_ENV === "production",
    // strict: it is set by the sign-in form and read by the next page on
    // the same site, and has no business arriving from anywhere else.
    sameSite: "strict" as const,
    path: PENDING_COOKIE_PATH,
    expires: expiresAt,
  };
}
