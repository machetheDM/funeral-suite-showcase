/**
 * The answers page reads this parlour only. A driver does not get the book.
 *
 *   npx tsx --test src/lib/db/staff-answers.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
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
} from "./test-support";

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
const purpose = { purpose: "answer from this parlour's records", route: "/answers" };

before(async () => {
  await seedTwoTenants();
});
beforeEach(async () => {
  await seedTwoTenants();
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("staff answers", () => {
  it("includes this parlour's member and refuses a driver", async () => {
    const brief = await withActor(ownerA, purpose, (dal) => dal.answers.brief());
    assert.equal(brief.members.some((member) => member.fullName === "Thandi Mokoena"), true);
    assert.equal(brief.waitingPeriodDays, null);
    await assert.rejects(
      () => withActor(driverA, purpose, (dal) => dal.answers.brief()),
      AccessDeniedError,
    );
  });
});
