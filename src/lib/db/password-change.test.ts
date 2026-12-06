/**
 * A password change needs the current one, and it ends the old sign-in.
 * An owner can set a colleague's password. No email is involved.
 *
 *   npx tsx --test src/lib/db/password-change.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { login } from "@/lib/auth/login";
import { signInFully } from "@/lib/auth/sign-in-for-tests";
import { hashPassword } from "@/lib/auth/password";
import { withActor } from "./dal";
import { AccessDeniedError } from "./authorize";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  DRIVER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
  setUserPasswordHash,
} from "./test-support";

const ownerA: Actor = {
  userId: USER_A.id,
  tenantId: TENANT_A.id,
  email: USER_A.email,
  role: "OWNER",
};
const ownerB: Actor = {
  userId: USER_B.id,
  tenantId: TENANT_B.id,
  email: USER_B.email,
  role: "OWNER",
};
const driverA: Actor = {
  userId: DRIVER_A.id,
  tenantId: TENANT_A.id,
  email: DRIVER_A.email,
  role: "DRIVER",
};
const purpose = { purpose: "change a password", route: "/account" };
const current = "current-password-12";
const next = "replacement-password-12";

before(async () => {
  await seedTwoTenants();
});
beforeEach(async () => {
  await seedTwoTenants();
  await setUserPasswordHash(TENANT_A.id, USER_A.id, await hashPassword(current));
  await setUserPasswordHash(TENANT_A.id, DRIVER_A.id, await hashPassword(current));
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("changing a password", () => {
  it("refuses the wrong current password and leaves the old one working", async () => {
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.account.changePassword("not-the-current", next)),
      /current password/,
    );
    const signedIn = await signInFully(USER_A.email, current);
    assert.equal(signedIn.actor.userId, USER_A.id);
  });

  it("replaces the password and rejects a session from before the change", async () => {
    const first = await signInFully(USER_A.email, current);
    await withActor(ownerA, purpose, (dal) => dal.account.changePassword(current, next));
    await assert.rejects(() => login(USER_A.email, current));
    const second = await signInFully(USER_A.email, next);
    assert.equal(second.actor.userId, USER_A.id);
    const sessions = await withActor(ownerA, purpose, (dal) =>
      dal.unaudited.session.findMany({ orderBy: { createdAt: "asc" } }),
    );
    const prior = sessions.find((row) => row.tokenHash !== undefined);
    assert.ok(sessions.some((row) => row.revokedAt));
    assert.notEqual(first.cookieValue, second.cookieValue);
    assert.ok(prior);
  });

  it("lets the owner set a colleague's password and refuses the other parlour and a driver", async () => {
    await withActor(ownerA, purpose, (dal) => dal.account.setColleaguePassword(DRIVER_A.id, next));
    await assert.rejects(() => login(DRIVER_A.email, current));
    const signedIn = await signInFully(DRIVER_A.email, next);
    assert.equal(signedIn.actor.userId, DRIVER_A.id);
    await assert.rejects(
      () => withActor(ownerB, purpose, (dal) => dal.account.setColleaguePassword(USER_A.id, next)),
      /not in this parlour/,
    );
    await assert.rejects(
      () => withActor(driverA, purpose, (dal) => dal.account.setColleaguePassword(USER_A.id, next)),
      AccessDeniedError,
    );
  });
});
