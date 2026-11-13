/**
 * A reminder is stored only when someone asks, and only with the number typed then.
 *
 *   npx tsx --test src/lib/db/anniversary.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { CASE_A, TENANT_A, TENANT_B, USER_A, USER_B, seedTwoTenants, clearFixtures, closeAdminPool } from "./test-support";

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
const purpose = { purpose: "record an anniversary reminder", route: "/anniversaries" };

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

describe("anniversary opt-in", () => {
  it("stores the name and number typed on the form, and who recorded the ask", async () => {
    const row = await withActor(ownerA, purpose, (dal) =>
      dal.anniversaries.record(CASE_A, {
        fullName: "Dineo Magagane",
        phone: "082 000 0000",
        monthDay: "09-26",
      }),
    );
    assert.equal(row.fullName, "Dineo Magagane");
    assert.equal(row.phone, "082 000 0000");
    assert.equal(row.recordedByUserId, USER_A.id);
    const blank = await withActor(ownerA, purpose, (dal) =>
      dal.anniversaries.record(CASE_A, { fullName: "Kabelo Magagane", monthDay: "09-26" }),
    );
    assert.equal(blank.phone, null);
  });

  it("lists this month's open reminders and hides a withdrawn one from the other parlour", async () => {
    const row = await withActor(ownerA, purpose, (dal) =>
      dal.anniversaries.record(CASE_A, { fullName: "Dineo Magagane", monthDay: "09-26" }),
    );
    await withActor(ownerA, purpose, (dal) =>
      dal.anniversaries.record(CASE_A, { fullName: "Later", monthDay: "10-02" }),
    );
    const due = await withActor(ownerA, purpose, (dal) => dal.anniversaries.dueThisMonth("2026-09-28"));
    assert.deepEqual(
      due.map((item) => item.fullName),
      ["Dineo Magagane"],
    );
    await withActor(ownerA, purpose, (dal) => dal.anniversaries.withdraw(row.id));
    const after = await withActor(ownerA, purpose, (dal) => dal.anniversaries.dueThisMonth("2026-09-28"));
    assert.equal(after.length, 0);
    const other = await withActor(ownerB, purpose, (dal) => dal.anniversaries.forCase(CASE_A));
    assert.equal(other.length, 0);
  });

  it("refuses a day that is not a day", async () => {
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.anniversaries.record(CASE_A, { fullName: "Dineo Magagane", monthDay: "02-30" }),
        ),
      /real month and day/,
    );
  });
});
