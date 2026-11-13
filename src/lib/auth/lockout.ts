/**
 * Holding sign-in for an account after too many wrong passwords.
 *
 * Nothing is stored for this. The failures are already in the audit trail,
 * one LOGIN_FAILED row each, and the hold is worked out from them the same
 * way a member's standing is worked out from premium events. A "locked"
 * column would be a second copy of that fact, and the two would disagree the
 * first time somebody cleared one by hand.
 *
 * WHAT IT DOES NOT DO
 *
 * It does not slow a guess at an email that is on no parlour's book. An
 * unknown email has no tenant, the trail is tenant-scoped, and a table of
 * attempts outside every tenant is exactly the kind of exception the
 * boundary exists to refuse. That is counted per connecting address
 * instead, in memory (address-limit.ts), and docs/THREAT-MODEL.md §10
 * names what is left.
 *
 * It can be used against a known person: five wrong guesses at the owner's
 * address hold the owner out for fifteen minutes. That is the trade every
 * lockout makes. The window is short, and attempts made during a hold do not
 * extend it.
 */

/** Wrong passwords inside the window before sign-in is held. */
export const LOCK_AFTER = 5;

/** How long the failures count for, and so how long a hold lasts at most. */
export const LOCK_WINDOW_MS = 15 * 60_000;

/** Shown with every refusal, whoever it is for, so it gives nothing away. */
export const LOCK_NOTICE = "After five wrong passwords, sign-in for that account waits fifteen minutes.";

/**
 * The member app's notice. The same rule, counted per phone: the PIN belongs
 * to the phone it was chosen on (migration 20261007120000).
 */
export const PIN_LOCK_NOTICE =
  "After five wrong PINs, this phone waits fifteen minutes before it asks again. After fifteen, it needs a new code from the parlour.";

/**
 * Wrong PINs on one phone, since its last good sign-in, after which the
 * phone is ended and the member needs a new code from the office.
 *
 * The hold alone allows five guesses every fifteen minutes for as long as
 * the phone stays enrolled: 480 a day, and over its 180 days about one PIN
 * in twelve. Fifteen is three holds' worth, enough for somebody who has
 * honestly forgotten, and it ends the phone after about half an hour of
 * guessing. The office can see who is asking for the new code.
 */
export const PIN_END_AFTER = 15;

export type FailedAttempt = {
  at: Date;
  /**
   * An attempt refused without its secret being checked: because of the
   * hold itself, or, for a PIN, because another check on the same phone
   * was already running. It is recorded and not counted.
   */
  held: boolean;
};

/**
 * Whether sign-in is held at `now`.
 *
 * Only real wrong passwords count. An attempt that was refused because the
 * account was already held is recorded and ignored here: if it counted,
 * somebody retrying every minute would never get back in, and neither would
 * the attacker's target.
 *
 * `clearedAt` is the last time something put the account back in good
 * standing: a successful sign-in, or the owner setting the password or
 * allowing sign-in again. Failures before it are forgiven.
 */
export function signInHeld(input: {
  failures: readonly FailedAttempt[];
  clearedAt: Date | null;
  now: Date;
}): boolean {
  const since = Math.max(input.now.getTime() - LOCK_WINDOW_MS, input.clearedAt?.getTime() ?? 0);
  const counted = input.failures.filter(
    (attempt) => !attempt.held && attempt.at.getTime() > since && attempt.at.getTime() <= input.now.getTime(),
  );
  return counted.length >= LOCK_AFTER;
}
