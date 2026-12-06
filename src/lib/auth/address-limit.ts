import { createHmac } from "node:crypto";
import { getPrisma } from "@/lib/db/client";
import { loadEnvOnce } from "@/lib/env";

/**
 * Sign-in attempts counted per connecting address, before any password is
 * checked. The per-account hold (lockout.ts) cannot slow somebody trying
 * many emails, or one email on no parlour's book: an unknown email has no
 * parlour and so no trail. This does.
 *
 * WHERE THE COUNT LIVES
 *
 * In the database, in "SignInAttempt" (migration 20261117120000), since 17
 * November 2026. Before that it was a Map in this process's memory: whole
 * only while the app ran as one replica, and forgotten whenever the replica
 * restarted, which with scale-to-zero is after five quiet minutes. A second
 * replica would have handed every guesser a second thirty tries. Now every
 * replica counts against the same rows, and a restart forgets nothing
 * (docs/THREAT-MODEL.md §10).
 *
 * It is the one table with no tenantId, because an attempt is counted
 * before anybody is looked up. The migration says why that is not a hole,
 * and the "outside-tenants" boundary check holds the table to that shape.
 *
 * Attempts from one address are counted one at a time, under an advisory
 * lock on the address for the length of the transaction: without it, thirty
 * attempts sent at once would each count the same twenty-nine rows and all
 * be let through, which is the race login.ts closes for one account.
 *
 * WHOSE ADDRESS
 *
 * The last entry of X-Forwarded-For: the one the host's own proxy added for
 * the connection it received. Earlier entries are whatever the sender
 * wrote, and keying on them would let anybody pick a fresh address per
 * try. That the host appends rather than passes through was proved on the
 * live site on 1 November 2026 by the "Prove the sign-in limit" workflow
 * (scripts/spikes/prove-address-limit.mjs): thirty-one attempts, each
 * claiming a different address, and the last refused.
 *
 * The address is stored as an HMAC under SESSION_SECRET, never as written:
 * an IP address is personal information under POPIA, and the count needs
 * only to tell two addresses apart.
 *
 * An office whose staff share one connection shares one count. The limit
 * is set for that: thirty in fifteen minutes is a bad morning for a whole
 * office, not a guessing run.
 */

/** Attempts from one address inside the window before the next is refused unchecked. */
export const ADDRESS_LIMIT = 30;

export const ADDRESS_WINDOW_MS = 15 * 60_000;

export const ADDRESS_LIMIT_NOTICE =
  "Too many sign-in attempts from this connection. Wait fifteen minutes and try again.";

/**
 * Which door is being knocked on. Counted apart: an office whose members
 * set up their phones at the counter, on the office's connection, must not
 * lock its own staff out, and staff signing in must not use up the
 * members' tries. "member" covers setting up a phone with a code and the
 * PIN on a phone already set up: a code that exists nowhere has no parlour
 * to record a wrong guess in, so nothing else slows somebody trying codes.
 * Members on one mobile network can reach the app from one shared address;
 * thirty tries in fifteen minutes is still far more than one small
 * parlour's members make between them.
 *
 * "second-step" is the code from an owner's or admin's authenticator app
 * (src/lib/auth/second-step.ts). Its own count, so that a password guesser
 * cannot use it up for the person who has the password and the phone.
 */
export type SignInDoor = "staff" | "member" | "second-step";

/** The address the host's proxy saw, or "direct" when there is no proxy (a local `next start`). */
export function connectingAddress(headers: Pick<Headers, "get">): string {
  const forwarded = headers.get("x-forwarded-for");
  const last = forwarded?.split(",").map((part) => part.trim()).filter(Boolean).at(-1);
  return last || "direct";
}

/** The address as the table holds it: a keyed hash, so the rows alone name no connection. */
export function addressKey(address: string): string {
  loadEnvOnce();
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("SESSION_SECRET is missing or shorter than 32 characters.");
  }
  // Its own key, derived, so this hash can never be mistaken for a session
  // or a bank statement's seal.
  const key = createHmac("sha256", secret).update("sign-in address count, version 1").digest();
  return createHmac("sha256", key).update(address).digest("hex");
}

/**
 * Counts this attempt and says whether it may go on. A refused attempt is
 * not counted, as the account hold does not count its own refusals: an
 * address that waits out the window gets back in. The window slides; it
 * does not reset on the quarter hour.
 */
export async function allowSignInFrom(
  door: SignInDoor,
  address: string,
  /** The moment of the attempt. Only tests pass one. */
  now: Date = new Date(),
  limit: number = ADDRESS_LIMIT,
): Promise<boolean> {
  const key = addressKey(address);
  const since = new Date(now.getTime() - ADDRESS_WINDOW_MS);
  return getPrisma().$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 AS held FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`${door}:${key}`}, 0))) AS lock`;
    // Every address's old rows, not only this one's: the table never holds
    // more than one window's attempts, whoever made them.
    await tx.$executeRaw`DELETE FROM "SignInAttempt" WHERE "at" <= ${since}`;
    const counted = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM "SignInAttempt"
      WHERE "door" = ${door} AND "addressKey" = ${key} AND "at" > ${since}`;
    if ((counted[0]?.n ?? 0) >= limit) return false;
    await tx.$executeRaw`
      INSERT INTO "SignInAttempt" ("door", "addressKey", "at") VALUES (${door}, ${key}, ${now})`;
    return true;
  });
}
