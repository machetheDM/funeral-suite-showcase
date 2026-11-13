/**
 * Sign-in to a trial parlour after its end date (src/lib/auth/login.ts).
 * A trial holds a prospect's staff sign-ins and whatever they typed, and a
 * forgotten one would keep both open until somebody ran `end`. From the day
 * after its end date the right password is refused, and says why; a wrong
 * one is answered as any wrong password is, so nothing is told to somebody
 * who does not already hold the password.
 *
 * A sign-in made on or before the last day ends with it, and a member's
 * phone in a trial is held to the same end date: it neither enrols nor
 * signs in with its PIN afterwards, and its session ends with the day.
 *
 *   npx tsx --test src/lib/auth/trial-sign-in.test.ts
 */
import { describe, it, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AuthError, INVALID_CREDENTIALS, login } from "./login";
import { MemberAuthError, enrolWithCode, signInWithPin } from "./member-login";
import { lookupMemberAccessCode, lookupSessionForAuth } from "./lookups";
import { SESSION_TTL_MS } from "./cookie";
import { hashToken, readSessionToken } from "./token";
import { PIN_REFUSED } from "@/lib/member-access";
import { withMemberCookiesForTests } from "@/lib/db/member";
import { trialClosesAt } from "@/lib/trial/ended";
import { hashPassword } from "./password";
import { LOCK_AFTER } from "./lockout";
import { disconnect } from "@/lib/db/client";
import { withActor } from "@/lib/db/dal";
import { addParlourDays, dayWords, parlourDayOf } from "@/lib/parlour-time";
import {
  MEMBER_T,
  TENANT_T,
  USER_T,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTrialFixture,
  seedTwoTenants,
  setUserPasswordHash,
} from "@/lib/db/test-support";

const PASSWORD = "correct-horse-trial-parlour";

const today = () => parlourDayOf(new Date());

async function endsOn(day: string): Promise<void> {
  await asOperator(TENANT_T.id, (q) => q(`UPDATE "Tenant" SET "trialEndsOn" = $1 WHERE "id" = $2`, [day, TENANT_T.id]));
}

/** The trial's sign-in rows, oldest first, read as the harness. */
async function trail() {
  return withActor(
    { userId: USER_T.id, tenantId: TENANT_T.id, email: "test-harness", role: "OWNER" },
    { purpose: "test harness inspecting the trail" },
    async (dal) => ({
      rows: await dal.unaudited.auditLog.findMany({
        where: { action: { in: ["LOGIN", "LOGIN_FAILED"] } },
        orderBy: { at: "asc" },
        select: { action: true, meta: true },
      }),
      sessions: await dal.unaudited.session.count(),
    }),
  );
}

const refusedAsEnded = (day: string) => (error: unknown) =>
  error instanceof AuthError && error.message === `This trial ended on ${dayWords(day)}.`;

beforeEach(async () => {
  await seedTwoTenants();
  await seedTrialFixture();
  await setUserPasswordHash(TENANT_T.id, USER_T.id, await hashPassword(PASSWORD));
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("signing in to a trial parlour", () => {
  it("refuses a sign-in to a trial after its end date", async () => {
    const yesterday = addParlourDays(today(), -1);
    await endsOn(yesterday);
    await assert.rejects(() => login(USER_T.email, PASSWORD), refusedAsEnded(yesterday));
    // Recorded, with no session opened.
    assert.deepEqual(await trail(), {
      rows: [{ action: "LOGIN_FAILED", meta: { trialEnded: true } }],
      sessions: 0,
    });
  });

  it("answers a wrong password to an ended trial as it answers any wrong password", async () => {
    await endsOn(addParlourDays(today(), -1));
    await assert.rejects(
      () => login(USER_T.email, "not the password"),
      (error: unknown) => error instanceof AuthError && error.message === INVALID_CREDENTIALS,
    );
    // And an email on no parlour's book, the same.
    await assert.rejects(
      () => login("nobody@trial-test-parlour.invalid", PASSWORD),
      (error: unknown) => error instanceof AuthError && error.message === INVALID_CREDENTIALS,
    );
  });

  it("signs in to a trial on its last day", async () => {
    await endsOn(today());
    const { actor } = await login(USER_T.email, PASSWORD);
    assert.equal(actor.tenantId, TENANT_T.id);
  });

  it("does not hold an owner out of an extended trial for the refusals after its end date", async () => {
    // The right password, refused because the trial had ended, is not a
    // guess. Counted, an owner who tried a few times would be held out of
    // the trial the operator then extended.
    const yesterday = addParlourDays(today(), -1);
    await endsOn(yesterday);
    for (let attempt = 0; attempt < LOCK_AFTER + 1; attempt += 1) {
      await assert.rejects(() => login(USER_T.email, PASSWORD), refusedAsEnded(yesterday));
    }
    await endsOn(addParlourDays(today(), 7));
    const { actor } = await login(USER_T.email, PASSWORD);
    assert.equal(actor.userId, USER_T.id);
  });
});

describe("how long a sign-in to a trial lasts", () => {
  async function sessionExpiry(cookieValue: string): Promise<Date> {
    const token = await readSessionToken(cookieValue);
    assert.ok(token);
    const row = await lookupSessionForAuth(hashToken(token));
    assert.ok(row);
    return row.expiresAt;
  }

  it("ends a sign-in made on a trial's last day when that day ends, not a week later", async () => {
    await endsOn(today());
    const { cookieValue } = await login(USER_T.email, PASSWORD);
    assert.equal((await sessionExpiry(cookieValue)).getTime(), trialClosesAt(today()).getTime());
  });

  it("keeps the usual length for a sign-in to a trial that ends after it", async () => {
    // The fixture's trial ends in 2099.
    const before = Date.now();
    const { cookieValue } = await login(USER_T.email, PASSWORD);
    const expiry = (await sessionExpiry(cookieValue)).getTime();
    assert.ok(expiry >= before + SESSION_TTL_MS && expiry <= Date.now() + SESSION_TTL_MS);
  });
});

describe("a member's phone in a trial parlour", () => {
  const PIN = "482915";
  const owner = { userId: USER_T.id, tenantId: TENANT_T.id, email: USER_T.email, role: "OWNER" as const };
  const office = { purpose: "test: give a trial account holder the app", route: "/book" };

  async function issue() {
    return withActor(owner, office, (dal) => dal.memberApp.issueCode(MEMBER_T));
  }

  async function memberTrail() {
    return withActor(owner, { purpose: "test harness inspecting the trail" }, (dal) =>
      dal.unaudited.auditLog.findMany({
        where: { action: "LOGIN_FAILED", actorMemberId: MEMBER_T },
        orderBy: { at: "asc" },
        select: { entity: true, meta: true },
      }),
    );
  }

  const memberRefusedAsEnded = (day: string) => (error: unknown) =>
    error instanceof MemberAuthError && error.message === `This trial ended on ${dayWords(day)}.`;

  it("refuses to enrol a phone after the trial's end date, and leaves the code unused", async () => {
    const { code } = await issue();
    const yesterday = addParlourDays(today(), -1);
    await endsOn(yesterday);
    await assert.rejects(
      withMemberCookiesForTests({}, () => enrolWithCode(code, PIN)),
      memberRefusedAsEnded(yesterday),
    );
    assert.equal((await lookupMemberAccessCode(hashToken(code)))?.usedAt, null);
    assert.deepEqual(await memberTrail(), [{ entity: "MemberAccessCode", meta: { reason: "trialEnded" } }]);
  });

  it("refuses the right PIN after the trial's end date, and answers a wrong one as any wrong PIN", async () => {
    const { code } = await issue();
    const phone = await withMemberCookiesForTests({}, () => enrolWithCode(code, PIN));
    const yesterday = addParlourDays(today(), -1);
    await endsOn(yesterday);
    await assert.rejects(
      withMemberCookiesForTests({ device: phone.deviceCookie }, () => signInWithPin("739104")),
      { message: PIN_REFUSED },
    );
    await assert.rejects(
      withMemberCookiesForTests({ device: phone.deviceCookie }, () => signInWithPin(PIN)),
      memberRefusedAsEnded(yesterday),
    );
    // Extended, the same phone and PIN work again: the refusal was not
    // counted as a wrong PIN.
    await endsOn(addParlourDays(today(), 7));
    const signedIn = await withMemberCookiesForTests({ device: phone.deviceCookie }, () => signInWithPin(PIN));
    assert.equal(signedIn.member.memberId, MEMBER_T);
  });

  it("ends a phone's session opened on the trial's last day when that day ends", async () => {
    await endsOn(today());
    const { code } = await issue();
    // Ten minutes before midnight on the last day, so the half hour a
    // session lasts would run past it.
    const late = new Date(trialClosesAt(today()).getTime() - 10 * 60_000);
    const phone = await withMemberCookiesForTests({}, () => enrolWithCode(code, PIN, late));
    const rows = await asOperator(TENANT_T.id, (q) =>
      q(`SELECT "expiresAt" FROM "MemberSession" WHERE "id" = $1`, [phone.member.sessionId]),
    );
    assert.equal(new Date(rows.rows[0].expiresAt as string).getTime(), trialClosesAt(today()).getTime());
  });
});
