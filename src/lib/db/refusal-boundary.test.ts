/**
 * A database guard's refusal leaves the data layer as a Refusal carrying the
 * guard's own sentence, not as Prisma's report of the call (refusal.ts).
 *
 *   npx tsx --test src/lib/db/refusal-boundary.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Refusal } from "@/lib/refusal";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { TENANT_A, USER_A, seedTwoTenants, clearFixtures, closeAdminPool } from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const purpose = { purpose: "test the edge of the data layer", route: "/plans" };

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

describe("a database guard's refusal at the data layer's edge", () => {
  it("arrives as a Refusal in the guard's own words, with no file path or table in it", async () => {
    const plan = await withActor(ownerA, purpose, (dal) =>
      dal.plans.add({ name: "Edge Silver", tier: "SILVER", monthlyPremiumCents: 9_900, coverAmountCents: 1_000_000, benefits: [] }),
    );
    // Past the data layer's own check, straight at the table, as a race
    // between two people would reach it: the guard is the rule.
    const refused = await withActor(ownerA, purpose, (dal) =>
      dal.unaudited.plan.update({ where: { id: plan.id }, data: { monthlyPremiumCents: 12_000 } }),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(refused instanceof Refusal, "the guard's raise did not come out as a Refusal");
    assert.equal(refused.message, "A plan's terms are never changed. New terms are a new plan.");
    assert.doesNotMatch(refused.message, /invocation|\.ts:|Raw query failed/);
  });

  it("leaves a fault that is not a guard as it was, for the error page", async () => {
    const failed = await withActor(ownerA, purpose, (dal) => dal.unaudited.$executeRawUnsafe("SELECT * FROM no_such_table")).then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(failed instanceof Error);
    assert.equal(failed instanceof Refusal, false);
  });
});
