/**
 * Credentials login, the pre-context lookups, requireActor, rotation, and
 * logout.
 *
 *   npx tsx --test src/lib/auth/auth.test.ts
 *
 * Named as sentences. Serial: these share fixture tenants with the rest of
 * the suite, and `--test-concurrency=1` is not decoration.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { login, logout, INVALID_CREDENTIALS } from "./login";
import { lookupUserForLogin } from "./lookups";
import { hashPassword } from "./password";
import {
  requireActor,
  withSessionCookieForTests,
  NO_SESSION,
  INVALID_SESSION,
} from "@/lib/db/actor";
import { withActor } from "@/lib/db/dal";
import { disconnect } from "@/lib/db/client";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  MEMBER_A,
  MEMBER_B,
  appPool,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
  setUserPasswordHash,
  setUserDisabledAt,
  asTenant,
} from "@/lib/db/test-support";

const PASSWORD_A = "correct-horse-parlour-a";
const PASSWORD_B = "correct-horse-parlour-b";

const ownerA = {
  userId: USER_A.id,
  tenantId: TENANT_A.id,
  email: USER_A.email,
  role: "OWNER" as const,
};

async function trail(tenantId: string) {
  return withActor(
    { userId: USER_A.id, tenantId, email: "test-harness", role: "OWNER" },
    { purpose: "test harness inspecting the trail" },
    async (dal) =>
      dal.unaudited.auditLog.findMany({
        orderBy: { at: "asc" },
        select: {
          tenantId: true,
          actorEmail: true,
          action: true,
          entity: true,
          entityId: true,
        },
      }),
  );
}

let app: Pool;
let hashA: string;
let hashB: string;

before(async () => {
  app = appPool();
  hashA = await hashPassword(PASSWORD_A);
  hashB = await hashPassword(PASSWORD_B);
  await seedTwoTenants();
  await setUserPasswordHash(TENANT_A.id, USER_A.id, hashA);
  await setUserPasswordHash(TENANT_B.id, USER_B.id, hashB);
});

beforeEach(async () => {
  await seedTwoTenants();
  await setUserPasswordHash(TENANT_A.id, USER_A.id, hashA);
  await setUserPasswordHash(TENANT_B.id, USER_B.id, hashB);
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await app.end();
  await disconnect();
});

describe("the pre-context login lookup", () => {
  it("app_lookup_user_for_login returns the other parlour's owner without a tenant context", async () => {
    // Direct SELECT on "User" with no GUC returns nothing — FORCE RLS. This
    // function is the sanctioned exception, so it must actually return the
    // row or nobody can sign in.
    const direct = await asTenant(app, null, async (q) => {
      const { rows } = await q(`SELECT email FROM "User" WHERE email = $1`, [USER_B.email]);
      return rows;
    });
    assert.deepEqual(direct, []);

    const rows = await asTenant(app, null, async (q) => {
      const { rows } = await q(
        `SELECT email, "tenantId" FROM app_lookup_user_for_login($1)`,
        [USER_B.email],
      );
      return rows;
    });

    assert.equal(rows.length, 1);
    assert.equal(rows[0].email, USER_B.email);
    assert.equal(rows[0].tenantId, TENANT_B.id);
  });

  it("app_lookup_user_for_login returns at most one row for one email", async () => {
    const known = await asTenant(app, null, async (q) => {
      const { rows } = await q(`SELECT count(*)::int AS n FROM app_lookup_user_for_login($1)`, [
        USER_A.email,
      ]);
      return rows[0].n;
    });
    assert.equal(known, 1);

    const unknown = await asTenant(app, null, async (q) => {
      const { rows } = await q(`SELECT count(*)::int AS n FROM app_lookup_user_for_login($1)`, [
        "nobody@not-a-parlour.invalid",
      ]);
      return rows[0].n;
    });
    assert.equal(unknown, 0);

    const viaClient = await lookupUserForLogin(USER_A.email);
    assert.equal(viaClient?.id, USER_A.id);
  });
});

describe("login", () => {
  it("a wrong password does not open a tenant context", async () => {
    await assert.rejects(() => login(USER_A.email, "not-the-password"), {
      message: INVALID_CREDENTIALS,
    });

    await assert.rejects(() => requireActor(), { message: NO_SESSION });

    const sessions = await withActor(ownerA, { purpose: "test inspecting sessions" }, (dal) =>
      dal.unaudited.session.findMany(),
    );
    assert.equal(sessions.length, 0);

    const leaked = await asTenant(app, null, async (q) => {
      const { rows } = await q(`SELECT count(*)::int AS n FROM "Member"`);
      return rows[0].n;
    });
    assert.equal(leaked, 0, "a failed login left Member visible with no tenant GUC");
  });

  it("LOGIN_FAILED for a known email is recorded in that parlour and not the other", async () => {
    await assert.rejects(() => login(USER_A.email, "not-the-password"), {
      message: INVALID_CREDENTIALS,
    });

    const here = (await trail(TENANT_A.id)).filter((e) => e.action === "LOGIN_FAILED");
    assert.equal(here.length, 1);
    assert.equal(here[0].actorEmail, USER_A.email);
    assert.equal(here[0].tenantId, TENANT_A.id);

    const there = (await trail(TENANT_B.id)).filter((e) => e.action === "LOGIN_FAILED");
    assert.deepEqual(there, []);
  });

  it("an unknown email produces no audit row", async () => {
    await assert.rejects(() => login("nobody@not-a-parlour.invalid", "anything-at-all"), {
      message: INVALID_CREDENTIALS,
    });

    assert.deepEqual(await trail(TENANT_A.id), []);
    assert.deepEqual(await trail(TENANT_B.id), []);
  });

  it("a disabled user cannot sign in and LOGIN_FAILED is recorded in that parlour", async () => {
    await setUserDisabledAt(TENANT_A.id, USER_A.id, new Date());

    await assert.rejects(() => login(USER_A.email, PASSWORD_A), {
      message: INVALID_CREDENTIALS,
    });

    await assert.rejects(() => requireActor(), { message: NO_SESSION });

    const sessions = await withActor(ownerA, { purpose: "test inspecting sessions" }, (dal) =>
      dal.unaudited.session.findMany(),
    );
    assert.equal(sessions.length, 0);

    const here = (await trail(TENANT_A.id)).filter((e) => e.action === "LOGIN_FAILED");
    assert.equal(here.length, 1);
    assert.equal(here[0].actorEmail, USER_A.email);
    assert.equal(here[0].tenantId, TENANT_A.id);

    const there = (await trail(TENANT_B.id)).filter((e) => e.action === "LOGIN_FAILED");
    assert.deepEqual(there, []);
  });

  it("a cookie issued before disable is rejected afterwards", async () => {
    // Disabling an account that is already signed in must kill the session
    // on the next restore. Checking only at login would leave a stolen
    // cookie working until expiry.
    const { cookieValue } = await login(USER_A.email, PASSWORD_A);
    const before = await withSessionCookieForTests(cookieValue, () => requireActor());
    assert.equal(before.userId, USER_A.id);

    await setUserDisabledAt(TENANT_A.id, USER_A.id, new Date());

    await assert.rejects(
      () => withSessionCookieForTests(cookieValue, () => requireActor()),
      { message: INVALID_SESSION },
    );
  });
});

describe("session rotation and logout", () => {
  it("a second login revokes the previous session so the old cookie is rejected", async () => {
    const first = await login(USER_A.email, PASSWORD_A);
    const second = await login(USER_A.email, PASSWORD_A);

    await assert.rejects(
      () => withSessionCookieForTests(first.cookieValue, () => requireActor()),
      { message: INVALID_SESSION },
    );

    const still = await withSessionCookieForTests(second.cookieValue, () => requireActor());
    assert.equal(still.userId, USER_A.id);
    assert.equal(still.tenantId, TENANT_A.id);

    const sessions = await withActor(ownerA, { purpose: "test inspecting rotated sessions" }, (dal) =>
      dal.unaudited.session.findMany({ orderBy: { createdAt: "asc" } }),
    );
    assert.equal(sessions.length, 2);
    assert.notEqual(sessions[0].revokedAt, null, "the first session was left usable after rotation");
    assert.equal(sessions[1].revokedAt, null);
  });

  it("logout revokes the session so the cookie is rejected afterwards", async () => {
    const { cookieValue } = await login(USER_A.email, PASSWORD_A);

    const before = await withSessionCookieForTests(cookieValue, () => requireActor());
    assert.equal(before.userId, USER_A.id);

    await logout(cookieValue);

    await assert.rejects(
      () => withSessionCookieForTests(cookieValue, () => requireActor()),
      { message: INVALID_SESSION },
    );

    const sessions = await withActor(ownerA, { purpose: "test inspecting logged-out sessions" }, (dal) =>
      dal.unaudited.session.findMany(),
    );
    assert.equal(sessions.length, 1);
    assert.notEqual(sessions[0].revokedAt, null, "logout left the session row unrevoked");
  });
});

describe("requireActor", () => {
  it("requireActor throws when there is no session", async () => {
    await assert.rejects(() => requireActor(), { message: NO_SESSION });
    await assert.rejects(
      () => withSessionCookieForTests(undefined, () => requireActor()),
      { message: NO_SESSION },
    );
  });

  it("requireActor returns the actor whose session was issued", async () => {
    const { actor, cookieValue } = await login(USER_A.email, PASSWORD_A);
    const got = await withSessionCookieForTests(cookieValue, () => requireActor());

    assert.equal(got.userId, actor.userId);
    assert.equal(got.userId, USER_A.id);
    assert.equal(got.tenantId, TENANT_A.id);
    assert.equal(got.email, USER_A.email);
    assert.equal(got.role, "OWNER");
  });

  it("a session cookie from parlour A cannot be used as parlour B", async () => {
    const { cookieValue } = await login(USER_A.email, PASSWORD_A);
    const got = await withSessionCookieForTests(cookieValue, () => requireActor());

    assert.equal(got.tenantId, TENANT_A.id);
    assert.notEqual(got.tenantId, TENANT_B.id);

    const visible = await withActor(got, { purpose: "session isolation" }, (dal) =>
      dal.members.list(),
    );
    assert.deepEqual(
      visible.map((m) => m.id),
      [MEMBER_A],
    );
    assert.equal(
      visible.some((m) => m.id === MEMBER_B),
      false,
      "parlour A's session listed parlour B's member",
    );
  });
});
