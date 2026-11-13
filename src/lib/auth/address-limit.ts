/**
 * Sign-in attempts counted per connecting address, before any password is
 * checked. The per-account hold (lockout.ts) cannot slow somebody trying
 * many emails, or one email on no parlour's book: an unknown email has no
 * parlour and so no trail. This does, without a table outside every
 * tenant, which the boundary refuses (lockout.ts says why).
 *
 * WHAT IT IS, HONESTLY
 *
 * A count in this process's memory. The app runs as one replica
 * (`--max-replicas 1`, docs/DEPLOY.md §6), so one count covers every
 * request. It starts again when the replica does, which with scale-to-zero
 * is after five quiet minutes: somebody guessing keeps it awake, and so
 * keeps their own count. A second replica would need this moved to the
 * database or the host's edge, and docs/THREAT-MODEL.md §10 says so.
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
 * An office whose staff share one connection shares one count. The limit
 * is set for that: thirty in fifteen minutes is a bad morning for a whole
 * office, not a guessing run.
 */

/** Attempts from one address inside the window before the next is refused unchecked. */
export const ADDRESS_LIMIT = 30;

export const ADDRESS_WINDOW_MS = 15 * 60_000;

/** Addresses remembered at once. Past this the oldest are forgotten, so a flood of addresses cannot fill memory. */
export const ADDRESSES_KEPT = 10_000;

export const ADDRESS_LIMIT_NOTICE =
  "Too many sign-in attempts from this connection. Wait fifteen minutes and try again.";

/** The address the host's proxy saw, or "direct" when there is no proxy (a local `next start`). */
export function connectingAddress(headers: Pick<Headers, "get">): string {
  const forwarded = headers.get("x-forwarded-for");
  const last = forwarded?.split(",").map((part) => part.trim()).filter(Boolean).at(-1);
  return last || "direct";
}

export class AddressLimit {
  private readonly attempts = new Map<string, number[]>();

  constructor(
    private readonly limit = ADDRESS_LIMIT,
    private readonly windowMs = ADDRESS_WINDOW_MS,
    private readonly kept = ADDRESSES_KEPT,
  ) {}

  /**
   * Counts this attempt and says whether it may go on. A refused attempt is
   * not counted, as the account hold does not count its own refusals: an
   * address that waits out the window gets back in.
   */
  allow(address: string, now: number = Date.now()): boolean {
    const since = now - this.windowMs;
    const recent = (this.attempts.get(address) ?? []).filter((at) => at > since);
    const allowed = recent.length < this.limit;
    if (allowed) recent.push(now);
    // Deleted and set again, so the Map's order is least recently tried
    // first, a refused address included: one still trying is not the one
    // to forget.
    this.attempts.delete(address);
    this.attempts.set(address, recent);
    while (this.attempts.size > this.kept) {
      const oldest = this.attempts.keys().next().value;
      if (oldest === undefined) break;
      this.attempts.delete(oldest);
    }
    return allowed;
  }

  get size(): number {
    return this.attempts.size;
  }
}

/** The one count for staff sign-in in this process. */
export const staffSignInLimit = new AddressLimit();

/**
 * The member app's door: setting up a phone with a code, and the PIN on a
 * phone already set up, counted together. A code that exists nowhere has
 * no parlour to record a wrong guess in, so before this nothing slowed
 * somebody trying codes (THREAT-MODEL.md §10, the member app's gaps).
 *
 * Its own count, not the staff one: an office whose members set up their
 * phones at the counter, on the office's connection, must not lock its own
 * staff out, and staff signing in must not use up the members' tries.
 * Members on one mobile network can reach the app from one shared address;
 * thirty tries in fifteen minutes is still far more than one small
 * parlour's members make between them.
 */
export const memberSignInLimit = new AddressLimit();
