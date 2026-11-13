/**
 * Words the family gave stay on the case file. They are not the family page.
 *
 *   npx tsx --test src/lib/db/review.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { lookupTributePage } from "@/lib/auth/lookups";
import { isTributePageSnapshot } from "@/lib/tribute-page";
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
const purpose = { purpose: "record words the family gave", route: "/cases" };
const words = "He taught the children of Jane Furse to read.";
const said = "The family said the service was conducted with care.";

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

describe("a review after the service", () => {
  it("stores the words and who wrote them down, and only a referral number that was typed", async () => {
    const row = await withActor(ownerA, purpose, (dal) =>
      dal.reviews.record(CASE_A, {
        body: said,
        referralName: "Kabelo Magagane",
        referralPhone: "082 000 1111",
      }),
    );
    assert.equal(row.body, said);
    assert.equal(row.referralPhone, "082 000 1111");
    assert.equal(row.recordedByUserId, USER_A.id);
    const plain = await withActor(ownerA, purpose, (dal) =>
      dal.reviews.record(CASE_A, { body: said }),
    );
    assert.equal(plain.referralName, null);
    assert.equal(plain.referralPhone, null);
  });

  it("refuses a referral number with no name", async () => {
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.reviews.record(CASE_A, { body: said, referralPhone: "082 000 1111" }),
        ),
      /person's name/,
    );
  });

  it("keeps the words off the family page and off the other parlour", async () => {
    const draft = await withActor(ownerA, purpose, (dal) => dal.tributes.save(CASE_A, words));
    await withActor(ownerA, purpose, (dal) => dal.tributes.approve(draft.id));
    const page = await withActor(ownerA, purpose, (dal) => dal.tributes.publish(CASE_A));
    await withActor(ownerA, purpose, (dal) => dal.reviews.record(CASE_A, { body: said }));
    const seen = await lookupTributePage(page.token);
    assert.ok(seen);
    assert.ok(isTributePageSnapshot(seen.snapshot));
    assert.equal(seen.snapshot.body, words);
    assert.equal(JSON.stringify(seen.snapshot).includes(said), false);
    const other = await withActor(ownerB, purpose, (dal) => dal.reviews.forCase(CASE_A));
    assert.equal(other.length, 0);
  });
});
