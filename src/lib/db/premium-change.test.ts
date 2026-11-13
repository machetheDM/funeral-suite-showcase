/**
 * Changing what a member pays, from a month (migration 20261023130000),
 * against the real database, and the months read against what each owed.
 *
 *   npx tsx --test src/lib/db/premium-change.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { memberStanding, premiumOwedFor, previousPremiumPeriod } from "@/lib/book-position";
import { premiumMonths } from "@/lib/book-summary";
import { parlourDayOf } from "@/lib/parlour-time";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  MEMBER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";

const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const staff: Actor = { ...owner, role: "STAFF" };
const context = { purpose: "test: changing a member's premium", route: "/book" };

const thisMonth = parlourDayOf(new Date()).slice(0, 7);
const lastMonth = previousPremiumPeriod(thisMonth) as string;

let app: Pool;

before(async () => {
  app = appPool();
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
  // On the book since before last month, at R150, and last month paid in full.
  await asOperator(TENANT_A.id, (q) =>
    q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000, "createdAt" = now() - interval '90 days' WHERE "id" = $1`, [
      MEMBER_A,
    ]),
  );
  await withActor(owner, context, (dal) =>
    dal.members.recordPremium(MEMBER_A, { kind: "RECEIVED", method: "CASH", period: lastMonth, amountCents: 15000 }),
  );
});

after(async () => {
  await clearFixtures();
  await app.end();
  await closeAdminPool();
  await disconnect();
});

async function fileOf() {
  const file = await withActor(owner, context, (dal) => dal.members.file(MEMBER_A));
  assert.ok(file);
  return file;
}

describe("changing what a member pays", () => {
  it("moves the premium from this month, records what it replaced and who, and keeps last month paid", async () => {
    await withActor(owner, context, (dal) =>
      dal.members.changePremium(MEMBER_A, { amountCents: 18000, reason: "Yearly increase" }),
    );
    const file = await fileOf();
    assert.equal(file.monthlyPremiumCents, 18000);
    assert.equal(file.premiumChanges.length, 1);
    assert.equal(file.premiumChanges[0].fromPeriod, thisMonth);
    assert.equal(file.premiumChanges[0].previousCents, 15000);
    assert.equal(file.premiumChanges[0].recordedBy.name, USER_A.name);

    const reading = {
      monthlyPremiumCents: file.monthlyPremiumCents,
      events: file.premiums,
      currentPeriod: thisMonth,
      joinedPeriod: parlourDayOf(file.createdAt).slice(0, 7),
      premiumChanges: file.premiumChanges,
    };
    // Last month was paid at what it owed then, so the member is due, not lapsed.
    assert.equal(memberStanding(reading), "DUE");
    assert.equal(memberStanding({ ...reading, premiumChanges: [] }), "LAPSED", "without the change, R150 reads short of R180");
    const [now, before] = premiumMonths({ ...reading, months: 2 });
    assert.deepEqual([now.owedCents, now.state], [18000, "OPEN"]);
    assert.deepEqual([before.owedCents, before.state], [15000, "PAID"]);
  });

  it("puts the reason in the audit trail, not on the row", async () => {
    await withActor(owner, context, (dal) =>
      dal.members.changePremium(MEMBER_A, { amountCents: 18000, reason: "Yearly increase" }),
    );
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'PremiumChange' AND "action" = 'CREATE'`),
    );
    assert.equal(rows.length, 1);
    assert.equal((rows[0].meta as { reason: string }).reason, "Yearly increase");
  });

  it("refuses staff, nothing, the same figure, and no reason", async () => {
    await assert.rejects(
      withActor(staff, context, (dal) => dal.members.changePremium(MEMBER_A, { amountCents: 18000, reason: "x" })),
      AccessDeniedError,
    );
    await assert.rejects(
      withActor(owner, context, (dal) => dal.members.changePremium(MEMBER_A, { amountCents: 0, reason: "x" })),
      /more than nothing/,
    );
    await assert.rejects(
      withActor(owner, context, (dal) => dal.members.changePremium(MEMBER_A, { amountCents: 15000, reason: "x" })),
      /already their premium/,
    );
    await assert.rejects(
      withActor(owner, context, (dal) => dal.members.changePremium(MEMBER_A, { amountCents: 18000, reason: " " })),
      /Say why/,
    );
    assert.equal((await fileOf()).monthlyPremiumCents, 15000);
  });

  it("refuses the premium typed straight over by the application", async () => {
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`UPDATE "Member" SET "monthlyPremiumCents" = 1 WHERE "id" = $1`, [MEMBER_A])),
      /only with a premium change/,
    );
  });

  it("refuses a change dated to an earlier month, and writes what it replaced itself", async () => {
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "PremiumChange" ("id", "tenantId", "memberId", "fromPeriod", "amountCents", "recordedByUserId")
           VALUES (gen_random_uuid(), $1, $2, $3, 18000, $4)`,
          [TENANT_A.id, MEMBER_A, lastMonth, USER_A.id],
        ),
      ),
      /changes from this month/,
    );
    await asTenant(app, TENANT_A.id, (q) =>
      q(
        `INSERT INTO "PremiumChange" ("id", "tenantId", "memberId", "fromPeriod", "previousCents", "amountCents", "recordedByUserId")
         VALUES (gen_random_uuid(), $1, $2, $3, 99999, 18000, $4)`,
        [TENANT_A.id, MEMBER_A, thisMonth, USER_A.id],
      ),
    );
    assert.equal((await fileOf()).premiumChanges[0].previousCents, 15000);
  });

  it("refuses the application editing or removing a change", async () => {
    await withActor(owner, context, (dal) =>
      dal.members.changePremium(MEMBER_A, { amountCents: 18000, reason: "Yearly increase" }),
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`UPDATE "PremiumChange" SET "amountCents" = 1`)),
      /permission denied/,
    );
    await assert.rejects(asTenant(app, TENANT_A.id, (q) => q(`DELETE FROM "PremiumChange"`)), /permission denied/);
  });

  it("refuses a change in one parlour that names another parlour's member", async () => {
    await assert.rejects(
      asTenant(app, TENANT_B.id, (q) =>
        q(
          `INSERT INTO "PremiumChange" ("id", "tenantId", "memberId", "fromPeriod", "amountCents", "recordedByUserId")
           VALUES (gen_random_uuid(), $1, $2, $3, 18000, $4)`,
          [TENANT_B.id, MEMBER_A, thisMonth, USER_A.id],
        ),
      ),
    );
    assert.equal((await fileOf()).monthlyPremiumCents, 15000);
  });
});

describe("what a month owed", () => {
  const steps = [
    { fromPeriod: "2026-03", previousCents: 10000 },
    { fromPeriod: "2026-07", previousCents: 12000 },
    { fromPeriod: "2026-07", previousCents: 13000 },
  ];

  it("is the figure on the row with no change, and for the months from the last change", () => {
    assert.equal(premiumOwedFor(15000, [], "2026-01"), 15000);
    assert.equal(premiumOwedFor(15000, steps, "2026-07"), 15000);
    assert.equal(premiumOwedFor(15000, steps, "2026-10"), 15000);
  });

  it("is the earliest later change's previous figure, and of two in a month the first one's", () => {
    assert.equal(premiumOwedFor(15000, steps, "2026-02"), 10000);
    assert.equal(premiumOwedFor(15000, steps, "2026-03"), 12000);
    assert.equal(premiumOwedFor(15000, steps, "2026-06"), 12000);
  });

  it("stops a member's months at the month before they were put on cover", () => {
    const months = premiumMonths({
      monthlyPremiumCents: 15000,
      events: [],
      currentPeriod: "2026-10",
      joinedPeriod: "2026-01",
      months: 12,
      premiumChanges: [{ fromPeriod: "2026-09", previousCents: 0 }],
    });
    assert.deepEqual(
      months.map((month) => month.period),
      ["2026-10", "2026-09"],
    );
  });
});
