/**
 * Insights through the data access layer: the owner only, one audit entry
 * of counts for a visit, one parlour's figures, and the kind of parlour
 * they were counted in. The figures themselves are tested without a
 * database in src/lib/insights.test.ts.
 *
 *   npx tsx --test src/lib/db/insights.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { previousPremiumPeriod } from "@/lib/book-position";
import { parlourDayOf } from "@/lib/parlour-time";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  DRIVER_A,
  MEMBER_A,
  MEMBER_T,
  TENANT_T,
  USER_T,
  appPool,
  asOperator,
  asTenant,
  seedTrialFixture,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const adminA: Actor = { ...ownerA, role: "ADMIN" };
const staffA: Actor = { ...ownerA, role: "STAFF" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const ownerT: Actor = { userId: USER_T.id, tenantId: TENANT_T.id, email: USER_T.email, role: "OWNER" };

const purpose = { purpose: "see what the business shows", route: "/insights" };

const PREMIUM = 15_000;
const CURRENT = parlourDayOf(new Date()).slice(0, 7);
const PREVIOUS = previousPremiumPeriod(CURRENT) as string;
const TWO_BACK = previousPremiumPeriod(PREVIOUS) as string;

function figures(actor: Actor = ownerA) {
  return withActor(actor, purpose, (dal) => dal.insights.figures(new Date()));
}

/**
 * Parlour A's member put on cover two months ago, with the first month paid
 * and last month not: lapsed by one month, with a number and permission to
 * be phoned, so Insights names them in the who-to-phone row. A reached call
 * and an open claim on somebody else's file are not needed for that.
 */
async function lapsedByOneMonth() {
  await withActor(ownerA, { purpose: "set up the test" }, async (dal) => {
    await dal.members.setMessageContact(MEMBER_A, {
      phone: "082 123 4567",
      smsConsent: false,
      whatsappConsent: false,
      callConsent: true,
    });
    await dal.members.recordPremium(MEMBER_A, { kind: "RECEIVED", method: "CASH", period: TWO_BACK, amountCents: PREMIUM });
  });
  await asOperator(TENANT_A.id, (q) =>
    q(`UPDATE "Member" SET "createdAt" = $1, "monthlyPremiumCents" = $2 WHERE "id" = $3`, [
      `${TWO_BACK}-02T08:00:00Z`,
      PREMIUM,
      MEMBER_A,
    ]),
  );
}

async function auditRows(actor: Actor) {
  return withActor(actor, purpose, (dal) =>
    dal.unaudited.auditLog.findMany({ where: { route: "/insights" }, orderBy: { at: "asc" } }),
  );
}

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

describe("Insights, through the data access layer", () => {
  it("the owner's Insights visit leaves one audit row with counts and no names", async () => {
    await lapsedByOneMonth();
    const result = await figures();
    const named = result.suggestions.find((row) => row.rule === "MISSED_ONE");
    assert.deepEqual(named?.toPhone?.map((row) => row.fullName), ["Thandi Mokoena"]);

    const rows = await auditRows(ownerA);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, "READ");
    assert.equal(rows[0].entity, "Member");
    assert.equal(rows[0].entityId, null);
    assert.deepEqual(rows[0].meta, { insights: true, members: 1, calls: 0, claims: 0, named: 1 });
    // Without the row's own id and time, which are made fresh each run: a
    // time ending .082Z, or an id with 082 in it, read as a phone number.
    const written: Record<string, unknown> = { ...rows[0] };
    delete written.id;
    delete written.at;
    assert.doesNotMatch(JSON.stringify(written), /Thandi|Mokoena|A-0001|082|\+27/);
  });

  it("refuses admin, staff and a driver, and records each refusal as ACCESS_DENIED", async () => {
    for (const actor of [adminA, staffA, driverA]) {
      await assert.rejects(() => figures(actor), AccessDeniedError);
    }
    const rows = await auditRows(ownerA);
    assert.deepEqual(
      rows.map((row) => [row.action, row.entity, (row.meta as { role?: string } | null)?.role]),
      [
        ["ACCESS_DENIED", "Tenant", "ADMIN"],
        ["ACCESS_DENIED", "Tenant", "STAFF"],
        ["ACCESS_DENIED", "Tenant", "DRIVER"],
      ],
    );
  });

  it("shows tenant B none of tenant A's figures", async () => {
    await lapsedByOneMonth();
    const a = await figures(ownerA);
    const b = await figures(ownerB);
    assert.deepEqual([a.book.withPremium, a.book.lapsed], [1, 1]);
    // B's one member was enrolled with no premium: on the book, not on cover.
    assert.deepEqual(
      [b.book.withPremium, b.book.lapsed, b.book.notOnCover, b.lastMonth.owed, b.afterCall.cents],
      [0, 0, 1, 0, 0],
    );
    assert.deepEqual(b.suggestions, []);
    assert.doesNotMatch(JSON.stringify(b), /Thandi|Mokoena|A-0001/);
    // And B's visit is in B's trail, not A's.
    assert.equal((await auditRows(ownerB)).length, 1);
    assert.equal((await auditRows(ownerA)).length, 1);
  });

  it("says which kind of parlour it counted", async () => {
    assert.equal((await figures()).kind, "LIVE");
    await setTenantKind(TENANT_A.id, "DEMO");
    try {
      assert.equal((await figures()).kind, "DEMO");
    } finally {
      await setTenantKind(TENANT_A.id, "LIVE");
    }
    await seedTrialFixture();
    assert.equal((await figures(ownerT)).kind, "TRIAL");
  });

  it("counts what a trial's staff recorded today and leaves out the made-up office sign-in", async () => {
    await seedTrialFixture();
    const office = "3333eee2-3333-4333-8333-333333333333";
    await asOperator(TENANT_T.id, async (q) => {
      await q(
        `INSERT INTO "User" ("id", "tenantId", "email", "name", "role", "disabledAt", "exampleOnly")
         VALUES ($1, $2, 'office@trial-test-parlour.invalid', 'Office (DEMO)', 'STAFF', app_now_utc(), true)`,
        [office, TENANT_T.id],
      );
      // The trial's seeded history, credited to the office, recorded this
      // morning when the trial was provisioned; and one the owner recorded.
      for (const [period, by] of [
        [PREVIOUS, office],
        [CURRENT, USER_T.id],
      ]) {
        await q(
          `INSERT INTO "PremiumEvent" ("id", "tenantId", "memberId", "kind", "amountCents", "period", "method", "recordedByUserId")
           VALUES (gen_random_uuid(), $1, $2, 'RECEIVED', 15000, $3, 'CASH', $4)`,
          [TENANT_T.id, MEMBER_T, period, by],
        );
      }
    });
    // One account holder the trial's staff added.
    const app = appPool();
    try {
      await asTenant(app, TENANT_T.id, async (q) => {
        const id = "3333aab4-3333-4333-8333-333333333333";
        await q(
          `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES ($1, $2, 'DEMO-02C', 'DEMO Lebo Ntuli')`,
          [id, TENANT_T.id],
        );
        await q(
          `INSERT INTO "TrialAccountHolder" ("id", "tenantId", "memberId", "scenario", "origin", "addedByUserId")
           VALUES (gen_random_uuid(), $1, $2, 'JOINED_THIS_MONTH', 'STAFF', $3)`,
          [TENANT_T.id, id, USER_T.id],
        );
      });
    } finally {
      await app.end();
    }
    const trial = await figures(ownerT);
    assert.deepEqual([trial.recordedToday.premiums, trial.recordedToday.holders], [1, 1]);
    assert.match(trial.recordedToday.line, /Premiums recorded: 1\..*Account holders added: 1\.$/);
    // A live parlour is told nothing about account holders.
    assert.equal((await figures()).recordedToday.holders, null);
  });
});
