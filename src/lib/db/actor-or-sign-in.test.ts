/**
 * Only a missing or ended sign-in goes to the sign-in page.
 *
 *   npx tsx --test src/lib/db/actor-or-sign-in.test.ts
 *
 * No database: both refusals here are decided before the session lookup.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NO_SESSION, INVALID_SESSION, SignInNeeded, actorOrSignIn, requireActor, withSessionCookieForTests } from "./actor";

/** Next's redirect is thrown, carrying where it goes in its digest. */
async function redirectedTo(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (error) {
    const digest = (error as { digest?: unknown }).digest;
    if (typeof digest !== "string" || !digest.startsWith("NEXT_REDIRECT")) throw error;
    return digest.split(";")[2] ?? null;
  }
}

describe("knowing who is signed in, or sending them to sign in", () => {
  it("names a missing session as a sign-in that is needed, not as any failure", async () => {
    await assert.rejects(
      () => withSessionCookieForTests(undefined, () => requireActor()),
      (error: unknown) => error instanceof SignInNeeded && error.message === NO_SESSION,
    );
  });

  it("names a cookie that does not verify the same way", async () => {
    await assert.rejects(
      () => withSessionCookieForTests("not-a-signed-token", () => requireActor()),
      (error: unknown) => error instanceof SignInNeeded && error.message === INVALID_SESSION,
    );
  });

  it("sends a person with no session to the sign-in page", async () => {
    assert.equal(await redirectedTo(() => withSessionCookieForTests(undefined, () => actorOrSignIn())), "/login");
  });

  it("sends a person whose cookie does not verify to the sign-in page", async () => {
    assert.equal(await redirectedTo(() => withSessionCookieForTests("forged", () => actorOrSignIn())), "/login");
  });
});
