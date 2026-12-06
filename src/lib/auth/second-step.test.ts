/**
 * The second step at sign-in for the owner and admins: the code from an
 * authenticator app, against real Postgres.
 *
 *   npx tsx --test src/lib/auth/second-step.test.ts
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { completeSecondStep, completeSecondStepSetUp, INVALID_CREDENTIALS, login, SecondStepNeeded } from "./login";
import { hashPassword } from "./password";
import { readSessionToken } from "./token";
import { totpAt } from "./totp";
import {
  hashRecoveryCode,
  newSecretFor,
  openSecret,
  readPending,
  recoveryCodeShape,
  sealSecret,
  SECOND_STEP_EXPIRED,
  SECOND_STEP_NOT_ON_DEMO,
  SECOND_STEP_SET_UP_STALE,
  SECOND_STEP_SET_UP_WRONG,
  SECOND_STEP_WRONG,
  secondStepRequired,
  signPending,
} from "./second-step";
import { requireActor, SignInNeeded, withSessionCookieForTests } from "@/lib/db/actor";
import { withActor } from "@/lib/db/dal";
import { disconnect } from "@/lib/db/client";
import {
  TENANT_A,
  USER_A,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
  setTenantKind,
  setUserPasswordHash,
} from "@/lib/db/test-support";
import type { Actor } from "@/lib/db/actor";

const PASSWORD = "correct-horse-second-step";
const ADMIN_A = { id: "1111adad-1111-4111-8111-111111111111", email: "admin@test-parlour-a.invalid", name: "Test Admin A" };

const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const admin: Actor = { userId: ADMIN_A.id, tenantId: TENANT_A.id, email: ADMIN_A.email, role: "ADMIN" };
const ctx = { purpose: "second step test", route: "/account" };

/** Turns the step on for a person the way the Account page does, and hands back the secret and the codes. */
async function turnOn(who: Actor, at: Date = new Date()): Promise<{ secret: string; recovery: string[] }> {
  const made = newSecretFor(who.userId);
  const recovery = await withActor(who, ctx, (dal) => dal.account.turnOnSecondStep(made.sealed, totpAt(made.secret, at), at));
  return { secret: made.secret, recovery };
}

/** The password step, which must stop short of a session for somebody with the step on. */
async function passwordOnly(email: string, now?: Date): Promise<string> {
  try {
    await login(email, PASSWORD, now);
  } catch (error) {
    if (error instanceof SecondStepNeeded) return error.pendingValue;
    throw error;
  }
  throw new Error("expected the second step to be asked for");
}

/** The password step for somebody with no step yet, which in a live parlour must stop short at setting one up. */
async function setUpAsked(email: string, now?: Date): Promise<SecondStepNeeded> {
  try {
    await login(email, PASSWORD, now);
  } catch (error) {
    if (error instanceof SecondStepNeeded) return error;
    throw error;
  }
  throw new Error("expected setting up the second step to be asked for");
}

async function sessions(who: Actor): Promise<number> {
  return withActor(who, ctx, (dal) => dal.unaudited.session.count({ where: { userId: who.userId, revokedAt: null } }));
}

let hash: string;

before(async () => {
  hash = await hashPassword(PASSWORD);
});

beforeEach(async () => {
  await seedTwoTenants();
  await asOperator(TENANT_A.id, async (q) => {
    await q(`INSERT INTO "User" ("id", "tenantId", "email", "name", "role") VALUES ($1, $2, $3, $4, 'ADMIN')`, [
      ADMIN_A.id,
      TENANT_A.id,
      ADMIN_A.email,
      ADMIN_A.name,
    ]);
  });
  await setUserPasswordHash(TENANT_A.id, USER_A.id, hash);
  await setUserPasswordHash(TENANT_A.id, ADMIN_A.id, hash);
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("the authenticator secret as the database keeps it", () => {
  it("opens for the person it was sealed for", () => {
    assert.equal(openSecret(USER_A.id, sealSecret(USER_A.id, "GEZDGNBVGY3TQOJQ")), "GEZDGNBVGY3TQOJQ");
  });

  it("does not open for anybody else, so one person's secret cannot be moved onto another", () => {
    assert.equal(openSecret(ADMIN_A.id, sealSecret(USER_A.id, "GEZDGNBVGY3TQOJQ")), null);
  });

  it("does not open once a single character of it is changed", () => {
    const sealed = sealSecret(USER_A.id, "GEZDGNBVGY3TQOJQ");
    const flipped = sealed.slice(0, -2) + (sealed.at(-2) === "A" ? "B" : "A") + sealed.at(-1);
    assert.equal(openSecret(USER_A.id, flipped), null);
  });

  it("is never the secret in the clear", () => {
    assert.equal(sealSecret(USER_A.id, "GEZDGNBVGY3TQOJQ").includes("GEZDGNBVGY3TQOJQ"), false);
  });
});

describe("recovery codes", () => {
  it("are read however a person types them, and nothing else is taken for one", () => {
    assert.equal(recoveryCodeShape("abcd-efgh-1089-mnop"), null, "0, 1, 8 and 9 are not in the alphabet");
    assert.equal(recoveryCodeShape("abcd efgh 2345 mnpq"), "ABCDEFGH2345MNPQ");
    assert.equal(recoveryCodeShape("123456"), null, "six digits is an app code, not a recovery code");
    assert.equal(hashRecoveryCode("ABCD-EFGH-2345-MNPQ"), hashRecoveryCode("abcdefgh2345mnpq"));
  });
});

describe("the half cookie between the password and the code", () => {
  it("names the person for ten minutes and no longer", async () => {
    const now = new Date();
    const { value } = await signPending(owner, now);
    assert.equal((await readPending(value, now))?.userId, USER_A.id);
    assert.equal(await readPending(value, new Date(now.getTime() + 11 * 60_000)), null);
  });

  it("is never taken for a session, even renamed", async () => {
    const { value } = await signPending(owner);
    assert.equal(await readSessionToken(value), null);
  });

  it("is never made for staff or a driver, who are not asked", async () => {
    const { value } = await signPending({ ...owner, role: "STAFF" });
    assert.equal(await readPending(value), null);
  });
});

describe("signing in with the second step on", () => {
  it("opens no session after the right password alone", async () => {
    await turnOn(owner);
    const before = await sessions(owner);
    await passwordOnly(USER_A.email);
    assert.equal(await sessions(owner), before);
  });

  it("opens a session once the code from the app is right", async () => {
    const { secret } = await turnOn(owner, new Date(Date.now() - 60_000));
    const pending = await passwordOnly(USER_A.email);
    const { cookieValue } = await completeSecondStep(totpAt(secret, new Date()), pending);
    const actor = await withSessionCookieForTests(cookieValue, () => requireActor());
    assert.equal(actor.userId, USER_A.id);
  });

  it("refuses a code that was already used, so one read over a shoulder does not work twice", async () => {
    const at = new Date();
    const { secret } = await turnOn(owner, new Date(at.getTime() - 90_000));
    await completeSecondStep(totpAt(secret, at), await passwordOnly(USER_A.email, at), at);
    await assert.rejects(() => completeSecondStep(totpAt(secret, at), undefined, at), { message: SECOND_STEP_EXPIRED });
    const again = await passwordOnly(USER_A.email, at);
    await assert.rejects(() => completeSecondStep(totpAt(secret, at), again, at), { message: SECOND_STEP_WRONG });
  });

  it("holds the account after five wrong codes, and then refuses the right code and the right password", async () => {
    const { secret } = await turnOn(owner, new Date(Date.now() - 60_000));
    const pending = await passwordOnly(USER_A.email);
    for (let n = 0; n < 5; n += 1) {
      await assert.rejects(() => completeSecondStep("000000", pending), { message: SECOND_STEP_WRONG });
    }
    await assert.rejects(() => completeSecondStep(totpAt(secret, new Date()), pending), { message: SECOND_STEP_WRONG });
    await assert.rejects(() => login(USER_A.email, PASSWORD), { message: INVALID_CREDENTIALS });
  });

  it("takes a recovery code once, for somebody whose phone is lost", async () => {
    const { recovery } = await turnOn(owner);
    const { cookieValue } = await completeSecondStep(recovery[0], await passwordOnly(USER_A.email));
    assert.equal((await withSessionCookieForTests(cookieValue, () => requireActor())).userId, USER_A.id);
    const again = await passwordOnly(USER_A.email);
    await assert.rejects(() => completeSecondStep(recovery[0], again), { message: SECOND_STEP_WRONG });
    const left = await withActor(owner, ctx, (dal) => dal.account.secondStep());
    assert.equal(left.recoveryLeft, 7);
  });

  it("refuses the code for somebody whose level was changed since the password, so an admin made staff is not let in as admin", async () => {
    const { secret } = await turnOn(admin, new Date(Date.now() - 60_000));
    const pending = await passwordOnly(ADMIN_A.email);
    await asOperator(TENANT_A.id, (q) => q(`UPDATE "User" SET role = 'STAFF' WHERE id = $1`, [ADMIN_A.id]));
    await assert.rejects(() => completeSecondStep(totpAt(secret, new Date()), pending), { message: SECOND_STEP_WRONG });
  });

  it("refuses a half cookie that was never signed by this server", async () => {
    await assert.rejects(() => completeSecondStep("123456", "not-a-token"), { message: SECOND_STEP_EXPIRED });
  });

  it("writes each wrong code to the parlour's trail as a failed sign-in", async () => {
    await turnOn(owner);
    const pending = await passwordOnly(USER_A.email);
    await assert.rejects(() => completeSecondStep("000000", pending), { message: SECOND_STEP_WRONG });
    const failed = await withActor(owner, ctx, (dal) =>
      dal.unaudited.auditLog.findMany({ where: { action: "LOGIN_FAILED", entityId: USER_A.id }, select: { meta: true } }),
    );
    assert.ok(failed.some((row) => (row.meta as Record<string, unknown> | null)?.secondStep === true));
  });

});

describe("turning the second step on and off", () => {
  it("saves nothing until a code from the app proves the app holds the secret", async () => {
    const made = newSecretFor(USER_A.id);
    await assert.rejects(() => withActor(owner, ctx, (dal) => dal.account.turnOnSecondStep(made.sealed, "000000")), {
      message: /not right/,
    });
    assert.equal((await withActor(owner, ctx, (dal) => dal.account.secondStep())).since, null);
  });

  it("refuses a secret that was made for somebody else", async () => {
    const theirs = newSecretFor(ADMIN_A.id);
    await assert.rejects(
      () => withActor(owner, ctx, (dal) => dal.account.turnOnSecondStep(theirs.sealed, totpAt(theirs.secret, new Date()))),
      { message: /expired/ },
    );
  });

  it("gives eight recovery codes, kept only as hashes", async () => {
    const { recovery } = await turnOn(owner);
    assert.equal(recovery.length, 8);
    assert.equal(new Set(recovery).size, 8);
    const kept = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "secondStepRecovery", "secondStepSecret" FROM "User" WHERE id = $1`, [USER_A.id]),
    );
    const row = kept.rows[0] as { secondStepRecovery: string[]; secondStepSecret: string };
    for (const code of recovery) {
      assert.equal(row.secondStepRecovery.includes(code), false);
      assert.ok(row.secondStepRecovery.includes(hashRecoveryCode(code)));
    }
    assert.match(row.secondStepSecret, /^v1\./);
  });

  it("is not offered to staff or a driver", async () => {
    const staff: Actor = { ...admin, role: "STAFF" };
    await asOperator(TENANT_A.id, (q) => q(`UPDATE "User" SET role = 'STAFF' WHERE id = $1`, [ADMIN_A.id]));
    assert.equal((await withActor(staff, ctx, (dal) => dal.account.secondStep())).offered, false);
    const made = newSecretFor(ADMIN_A.id);
    await assert.rejects(() => withActor(staff, ctx, (dal) => dal.account.turnOnSecondStep(made.sealed, totpAt(made.secret, new Date()))));
  });

  it("is turned off only with a code or a recovery code, not by a session alone", async () => {
    const { recovery } = await turnOn(owner);
    await assert.rejects(() => withActor(owner, ctx, (dal) => dal.account.turnOffSecondStep("000000")), { message: SECOND_STEP_WRONG });
    await withActor(owner, ctx, (dal) => dal.account.turnOffSecondStep(recovery[3]));
    assert.equal((await withActor(owner, ctx, (dal) => dal.account.secondStep())).since, null);
    // In a live parlour that is how it moves to a new phone: the next
    // sign-in sets one up, and the password alone opens nothing.
    assert.equal((await setUpAsked(USER_A.email)).setUp, true);
  });

  it("can be reset by the owner for an admin whose phone is lost, and never by an admin for the owner", async () => {
    await turnOn(admin);
    await turnOn(owner);
    await assert.rejects(() => withActor(admin, ctx, (dal) => dal.account.resetColleagueSecondStep(USER_A.id)));
    await withActor(owner, ctx, (dal) => dal.account.resetColleagueSecondStep(ADMIN_A.id));
    assert.equal((await setUpAsked(ADMIN_A.email)).setUp, true, "they set up a new phone at their next sign-in");
  });

  it("is refused on the demonstration parlour, whose password is published, by the database as well as the page", async () => {
    const restore = await setTenantKind(TENANT_A.id, "DEMO").then(() => () => setTenantKind(TENANT_A.id, "LIVE"));
    try {
      const made = newSecretFor(USER_A.id);
      await assert.rejects(
        () => withActor(owner, ctx, (dal) => dal.account.turnOnSecondStep(made.sealed, totpAt(made.secret, new Date()))),
        { message: SECOND_STEP_NOT_ON_DEMO },
      );
      await assert.rejects(
        () =>
          asOperator(TENANT_A.id, (q) =>
            q(`UPDATE "User" SET "secondStepSecret" = 'v1.x', "secondStepSince" = now() WHERE id = $1`, [USER_A.id]),
          ),
        /second step stays off/,
      );
    } finally {
      await restore();
    }
  });

  it("is held whole by the database: a secret with no date is refused", async () => {
    await assert.rejects(
      () => asOperator(TENANT_A.id, (q) => q(`UPDATE "User" SET "secondStepSecret" = 'v1.x' WHERE id = $1`, [USER_A.id])),
      /User_second_step_whole/,
    );
  });

  it("keeps the recovery codes as hashes in the database, refusing one written in the clear", async () => {
    await assert.rejects(
      () =>
        asOperator(TENANT_A.id, (q) =>
          q(`UPDATE "User" SET "secondStepSecret" = 'v1.x', "secondStepSince" = now(), "secondStepRecovery" = ARRAY['ABCD-EFGH'] WHERE id = $1`, [
            USER_A.id,
          ]),
        ),
      /User_second_step_recovery_hashed/,
    );
  });
});


describe("required for the owner and admins in a live parlour", () => {
  it("opens no session after the right password, and sends somebody with none to set it up", async () => {
    const before = await sessions(owner);
    const asked = await setUpAsked(USER_A.email);
    assert.equal(asked.setUp, true);
    assert.equal(asked.path, "/login/second-step/set-up");
    assert.equal(await sessions(owner), before);
  });

  it("turns it on and opens the session once the new app's first code is right, with eight recovery codes shown once", async () => {
    const asked = await setUpAsked(USER_A.email);
    const made = newSecretFor(USER_A.id);
    const done = await completeSecondStepSetUp(made.sealed, totpAt(made.secret, new Date()), asked.pendingValue);
    assert.equal(done.recovery.length, 8);
    assert.equal((await withSessionCookieForTests(done.cookieValue, () => requireActor())).userId, USER_A.id);
    const step = await withActor(owner, ctx, (dal) => dal.account.secondStep());
    assert.ok(step.since);
    assert.equal(step.required, true);
    const trail = await withActor(owner, ctx, (dal) =>
      dal.unaudited.auditLog.findMany({ where: { entityId: USER_A.id, action: "UPDATE" }, select: { meta: true } }),
    );
    assert.deepEqual(trail.map((row) => row.meta), [{ secondStep: "on", atSignIn: true }]);
    // And the next sign-in asks for a code, not for a set-up.
    assert.equal((await setUpAsked(USER_A.email)).setUp, false);
  });

  it("saves nothing for a wrong first code, and counts it as a failed sign-in toward the hold", async () => {
    const asked = await setUpAsked(USER_A.email);
    const made = newSecretFor(USER_A.id);
    for (let n = 0; n < 5; n += 1) {
      await assert.rejects(() => completeSecondStepSetUp(made.sealed, "000000", asked.pendingValue), {
        message: SECOND_STEP_SET_UP_WRONG,
      });
    }
    assert.equal((await withActor(owner, ctx, (dal) => dal.account.secondStep())).since, null);
    await assert.rejects(() => completeSecondStepSetUp(made.sealed, totpAt(made.secret, new Date()), asked.pendingValue), {
      message: SECOND_STEP_SET_UP_WRONG,
    });
    await assert.rejects(() => login(USER_A.email, PASSWORD), { message: INVALID_CREDENTIALS });
  });

  it("refuses a secret made for somebody else, so one person cannot set up an app for another", async () => {
    const asked = await setUpAsked(USER_A.email);
    const theirs = newSecretFor(ADMIN_A.id);
    await assert.rejects(() => completeSecondStepSetUp(theirs.sealed, totpAt(theirs.secret, new Date()), asked.pendingValue), {
      message: SECOND_STEP_SET_UP_STALE,
    });
  });

  it("keeps the first app when a second set-up arrives for the same person, as from a second tab", async () => {
    const asked = await setUpAsked(USER_A.email);
    const first = newSecretFor(USER_A.id);
    const second = newSecretFor(USER_A.id);
    await completeSecondStepSetUp(first.sealed, totpAt(first.secret, new Date()), asked.pendingValue);
    await assert.rejects(() => completeSecondStepSetUp(second.sealed, totpAt(second.secret, new Date()), asked.pendingValue), {
      message: SECOND_STEP_SET_UP_STALE,
    });
    const kept = await asOperator(TENANT_A.id, (q) => q(`SELECT "secondStepSecret" FROM "User" WHERE id = $1`, [USER_A.id]));
    assert.equal(openSecret(USER_A.id, (kept.rows[0] as { secondStepSecret: string }).secondStepSecret), first.secret);
  });

  it("does not take a set-up half cookie for a code, nor a code's half cookie for a set-up", async () => {
    const asked = await setUpAsked(USER_A.email);
    await assert.rejects(() => completeSecondStep("123456", asked.pendingValue), { message: SECOND_STEP_EXPIRED });
    const { secret } = await turnOn(admin, new Date(Date.now() - 60_000));
    const pending = await passwordOnly(ADMIN_A.email);
    const made = newSecretFor(ADMIN_A.id);
    await assert.rejects(() => completeSecondStepSetUp(made.sealed, totpAt(made.secret, new Date()), pending), {
      message: SECOND_STEP_EXPIRED,
    });
    assert.ok(secret);
  });

  it("ends a session the owner or an admin already had without it, so it is required from the next request, not the next sign-in", async () => {
    const { recovery } = await turnOn(owner, new Date(Date.now() - 60_000));
    const { cookieValue } = await completeSecondStep(recovery[0], await passwordOnly(USER_A.email));
    assert.equal((await withSessionCookieForTests(cookieValue, () => requireActor())).userId, USER_A.id);
    // Moved to a new phone, or reset: the old session ends at once.
    await withActor(owner, ctx, (dal) => dal.account.turnOffSecondStep(recovery[1]));
    await assert.rejects(() => withSessionCookieForTests(cookieValue, () => requireActor()), SignInNeeded);
  });

  it("is offered, not required, in a trial, and never asked of staff or a driver", async () => {
    await asOperator(TENANT_A.id, (q) => q(`UPDATE "User" SET role = 'STAFF' WHERE id = $1`, [ADMIN_A.id]));
    const { actor } = await login(ADMIN_A.email, PASSWORD);
    assert.equal(actor.role, "STAFF");
    assert.equal(secondStepRequired("TRIAL", "OWNER"), false);
    assert.equal(secondStepRequired("DEMO", "OWNER"), false);
    assert.equal(secondStepRequired("LIVE", "ADMIN"), true);
    assert.equal(secondStepRequired("LIVE", "DRIVER"), false);
  });
});
