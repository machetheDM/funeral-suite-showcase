/**
 * The owner adds a person and can end their sign-in. A second owner is refused.
 *
 *   npx tsx --test src/lib/db/colleagues.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { login, INVALID_CREDENTIALS } from "@/lib/auth/login";
import { signInFully } from "@/lib/auth/sign-in-for-tests";
import { withActor } from "./dal";
import { AccessDeniedError } from "./authorize";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  DRIVER_A,
  TENANT_A,
  USER_A,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
  setUserPasswordHash,
} from "./test-support";
import { hashPassword } from "@/lib/auth/password";

const ownerA: Actor = {
  userId: USER_A.id,
  tenantId: TENANT_A.id,
  email: USER_A.email,
  role: "OWNER",
};
const driverA: Actor = {
  userId: DRIVER_A.id,
  tenantId: TENANT_A.id,
  email: DRIVER_A.email,
  role: "DRIVER",
};
const purpose = { purpose: "add a person who can sign in", route: "/account" };
const password = "colleague-password-12";

before(async () => {
  await seedTwoTenants();
});
beforeEach(async () => {
  await seedTwoTenants();
  await setUserPasswordHash(TENANT_A.id, DRIVER_A.id, await hashPassword(password));
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("adding a colleague", () => {
  it("lets the new person sign in and refuses a second owner role and a driver who tries to add someone", async () => {
    const created = await withActor(ownerA, purpose, (dal) =>
      dal.account.addColleague({
        name: "Palesa Mokwena",
        email: "palesa@test-parlour-a.invalid",
        role: "STAFF",
        password,
      }),
    );
    const signedIn = await signInFully("palesa@test-parlour-a.invalid", password);
    assert.equal(signedIn.actor.userId, created.id);
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.account.addColleague({
            name: "Second Owner",
            email: "second@test-parlour-a.invalid",
            role: "OWNER" as "STAFF",
            password,
          }),
        ),
      /staff, admin, or driver/,
    );
    await assert.rejects(
      () =>
        withActor(driverA, purpose, (dal) =>
          dal.account.addColleague({
            name: "Nope",
            email: "nope@test-parlour-a.invalid",
            role: "STAFF",
            password,
          }),
        ),
      AccessDeniedError,
    );
  });

  it("ends a colleague sign-in so the old password is refused with the generic error", async () => {
    await withActor(ownerA, purpose, (dal) => dal.account.setColleagueAccess(DRIVER_A.id, false));
    await assert.rejects(() => login(DRIVER_A.email, password), { message: INVALID_CREDENTIALS });
    await withActor(ownerA, purpose, (dal) => dal.account.setColleagueAccess(DRIVER_A.id, true));
    const back = await signInFully(DRIVER_A.email, password);
    assert.equal(back.actor.userId, DRIVER_A.id);
  });
});
