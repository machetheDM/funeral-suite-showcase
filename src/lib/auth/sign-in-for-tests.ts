import { completeSecondStep, completeSecondStepSetUp, login, SecondStepNeeded } from "./login";
import { newSecretFor, readPending } from "./second-step";
import { totpAt } from "./totp";
import type { Actor } from "@/lib/db/actor";

/**
 * Tests only. A whole staff sign-in, as a person at the screen would do it:
 * the password, then, for an owner or admin in a live parlour, setting up
 * an authenticator the first time and a recovery code after that. For the
 * many tests about sessions, passwords and holds that are not about the
 * second step; second-step.test.ts takes each step by hand.
 *
 * What the set-up gave is kept per person, for this process only. The
 * fixtures are made afresh before each test, and a fresh person sets up
 * afresh, replacing what was kept.
 */
const kept = new Map<string, string[]>();

export async function signInFully(
  email: string,
  password: string,
  now: Date = new Date(),
): Promise<{ actor: Actor; cookieValue: string }> {
  try {
    return await login(email, password, now);
  } catch (error) {
    if (!(error instanceof SecondStepNeeded)) throw error;
    if (error.setUp) {
      // Who the half cookie names: readPending is what the set-up page
      // reads too, so the helper sees what the page would.
      const person = await readPending(error.pendingValue, now, "set-up");
      if (!person) throw new Error("the set-up half cookie did not read back");
      const made = newSecretFor(person.userId);
      const done = await completeSecondStepSetUp(made.sealed, totpAt(made.secret, now), error.pendingValue, now);
      kept.set(person.userId, done.recovery);
      return { actor: done.actor, cookieValue: done.cookieValue };
    }
    const person = await readPending(error.pendingValue, now);
    const codes = person ? kept.get(person.userId) : undefined;
    const code = codes?.shift();
    if (!code) throw new Error("this person has the second step on, set up outside signInFully");
    return completeSecondStep(code, error.pendingValue, now);
  }
}
