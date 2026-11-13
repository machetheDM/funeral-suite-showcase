/**
 * Two parlours, one database. Every test here is a way one of them could end
 * up reading or writing the other's records.
 *
 *   npx tsx --test src/lib/db/rls-isolation.test.ts
 *
 * These run as app_user against a real Postgres, because row-level security is
 * SQL in a migration and a mock of it proves nothing. `npm run db:up` first.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import {
  TENANT_A,
  TENANT_B,
  MEMBER_A,
  MEMBER_B,
  USER_A,
  USER_B,
  appPool,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
  asTenant,
  asOperator,
  allowFixtureNotifications,
  enrolFixturePhone,
  openMemberApp,
  placeFixtureReceipt,
  recordFixtureAttempt,
  saveFixtureTemplate,
} from "./test-support";

/** Postgres raises this when a row fails a policy's WITH CHECK. */
const INSUFFICIENT_PRIVILEGE = "42501";
/** Raised when a foreign key finds nothing to point at. */
const FOREIGN_KEY_VIOLATION = "23503";

let app: Pool;

before(async () => {
  app = appPool();
  await seedTwoTenants();
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await app.end();
});

describe("reading across the tenant boundary", () => {
  it("shows a parlour its own members and no others", async () => {
    const names = await asTenant(app, TENANT_A.id, async (q) => {
      const { rows } = await q(`SELECT "fullName" FROM "Member" ORDER BY "fullName"`);
      return rows.map((r) => r.fullName);
    });

    assert.deepEqual(names, ["Thandi Mokoena"]);
  });

  it("shows the other parlour a completely different set", async () => {
    const names = await asTenant(app, TENANT_B.id, async (q) => {
      const { rows } = await q(`SELECT "fullName" FROM "Member" ORDER BY "fullName"`);
      return rows.map((r) => r.fullName);
    });

    assert.deepEqual(names, ["Sipho Ndlovu"]);
  });

  it("hides the other parlour's case files", async () => {
    const refs = await asTenant(app, TENANT_A.id, async (q) => {
      const { rows } = await q(`SELECT "reference" FROM "Case"`);
      return rows.map((r) => r.reference);
    });

    assert.deepEqual(refs, ["A-C-001"]);
  });

  it("returns nothing for a row fetched by id from the wrong parlour", async () => {
    // The dangerous shape: an id arrives in a URL and the query looks up by
    // primary key, so no WHERE clause on tenantId was ever written.
    const rows = await asTenant(app, TENANT_A.id, async (q) => {
      const { rows } = await q(`SELECT * FROM "Member" WHERE "id" = $1`, [MEMBER_B]);
      return rows;
    });

    assert.equal(rows.length, 0, "Parlour A fetched Parlour B's member by id");
  });

  it("shows a parlour only itself in the tenant table", async () => {
    const slugs = await asTenant(app, TENANT_A.id, async (q) => {
      const { rows } = await q(`SELECT "slug" FROM "Tenant"`);
      return rows.map((r) => r.slug);
    });

    assert.deepEqual(slugs, [TENANT_A.slug]);
  });
});

describe("a query that forgot to open a tenant context", () => {
  it("returns nothing at all rather than everything", async () => {
    // This is the whole argument for putting the boundary in the database. A
    // filter in application code that is accidentally omitted returns every
    // row in the table. An omitted context here returns zero, because
    // app_current_tenant() is NULL and `"tenantId" = NULL` is never true.
    const counts = await asTenant(app, null, async (q) => {
      const members = await q(`SELECT count(*)::int AS n FROM "Member"`);
      const cases = await q(`SELECT count(*)::int AS n FROM "Case"`);
      const tenants = await q(`SELECT count(*)::int AS n FROM "Tenant"`);
      return {
        members: members.rows[0].n,
        cases: cases.rows[0].n,
        tenants: tenants.rows[0].n,
      };
    });

    assert.deepEqual(counts, { members: 0, cases: 0, tenants: 0 });
  });

  it("refuses the insert too, rather than filing it under nobody", async () => {
    await assert.rejects(
      () =>
        asTenant(app, null, (q) =>
          q(
            `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName")
             VALUES (gen_random_uuid(), $1, 'X-0001', 'Nobody')`,
            [TENANT_A.id],
          ),
        ),
      (e: { code?: string }) => e.code === INSUFFICIENT_PRIVILEGE,
    );
  });
});

describe("writing across the tenant boundary", () => {
  it("rejects an insert that names another parlour's id", async () => {
    await assert.rejects(
      () =>
        asTenant(app, TENANT_A.id, (q) =>
          q(
            `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName")
             VALUES (gen_random_uuid(), $1, 'SMUGGLED', 'Planted By A')`,
            [TENANT_B.id],
          ),
        ),
      (e: { code?: string }) => e.code === INSUFFICIENT_PRIVILEGE,
      "Parlour A inserted a member into Parlour B's book",
    );
  });

  it("cannot move one of its own rows into another parlour", async () => {
    await assert.rejects(
      () =>
        asTenant(app, TENANT_A.id, (q) =>
          q(`UPDATE "Member" SET "tenantId" = $1 WHERE "membershipNo" = 'A-0001'`, [
            TENANT_B.id,
          ]),
        ),
      (e: { code?: string }) => e.code === INSUFFICIENT_PRIVILEGE,
    );
  });

  it("silently affects no rows when updating another parlour's record", async () => {
    // Not an error — the row is simply not visible, so the UPDATE matches
    // nothing. Worth asserting explicitly: a handler that treats "0 rows
    // updated" as success would report a change that never happened.
    const affected = await asTenant(app, TENANT_A.id, async (q) => {
      const res = await q(`UPDATE "Member" SET "fullName" = 'Overwritten' WHERE "id" = $1`, [
        MEMBER_B,
      ]);
      return res.rowCount;
    });

    assert.equal(affected, 0);

    const stillIntact = await asTenant(app, TENANT_B.id, async (q) => {
      const { rows } = await q(`SELECT "fullName" FROM "Member" WHERE "id" = $1`, [MEMBER_B]);
      return rows[0]?.fullName;
    });

    assert.equal(stillIntact, "Sipho Ndlovu");
  });

  it("cannot create or rename a parlour", async () => {
    // app_user holds SELECT on Tenant and nothing else. Provisioning is an
    // operator action; no request should be able to do it.
    await assert.rejects(
      () =>
        asTenant(app, TENANT_A.id, (q) =>
          q(`UPDATE "Tenant" SET "name" = 'Renamed' WHERE "id" = $1`, [TENANT_A.id]),
        ),
      (e: { code?: string }) => e.code === INSUFFICIENT_PRIVILEGE,
    );
  });
});

describe("the audit log", () => {
  it("accepts an entry for the current parlour", async () => {
    const id = await asTenant(app, TENANT_A.id, async (q) => {
      const { rows } = await q(
        `INSERT INTO "AuditLog" ("id", "tenantId", "action", "entity", "entityId", "purpose")
         VALUES (gen_random_uuid(), $1, 'READ', 'Member', $2, 'test')
         RETURNING "id"`,
        [TENANT_A.id, MEMBER_B],
      );
      return rows[0].id;
    });

    assert.ok(id);
  });

  it("refuses an entry written against another parlour", async () => {
    await assert.rejects(
      () =>
        asTenant(app, TENANT_A.id, (q) =>
          q(
            `INSERT INTO "AuditLog" ("id", "tenantId", "action", "entity")
             VALUES (gen_random_uuid(), $1, 'READ', 'Member')`,
            [TENANT_B.id],
          ),
        ),
      (e: { code?: string }) => e.code === INSUFFICIENT_PRIVILEGE,
    );
  });

  it("cannot be edited afterwards, including by us", async () => {
    await assert.rejects(
      () =>
        asTenant(app, TENANT_A.id, (q) =>
          q(`UPDATE "AuditLog" SET "purpose" = 'rewritten' WHERE "tenantId" = $1`, [
            TENANT_A.id,
          ]),
        ),
      (e: { code?: string }) => e.code === INSUFFICIENT_PRIVILEGE,
      "the audit trail is editable — it answers nothing if it is",
    );
  });

  it("cannot be deleted afterwards, including by us", async () => {
    await assert.rejects(
      () =>
        asTenant(app, TENANT_A.id, (q) =>
          q(`DELETE FROM "AuditLog" WHERE "tenantId" = $1`, [TENANT_A.id]),
        ),
      (e: { code?: string }) => e.code === INSUFFICIENT_PRIVILEGE,
    );
  });

  it("does not show one parlour who read the other's files", async () => {
    const visible = await asTenant(app, TENANT_B.id, async (q) => {
      const { rows } = await q(`SELECT count(*)::int AS n FROM "AuditLog"`);
      return rows[0].n;
    });

    assert.equal(visible, 0);
  });
});

describe("the member app's inbox and notifications", () => {
  // One of each in parlour A: a receipt in a member's inbox, a phone that
  // allowed notifications, and an attempt to wake it. The member app is
  // opened to place them and closed again; the rows stay, as they would.
  before(async () => {
    const close = await openMemberApp(TENANT_A.id);
    try {
      await asOperator(TENANT_A.id, (q) =>
        q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000 WHERE "id" = $1`, [MEMBER_A]),
      );
      await saveFixtureTemplate(TENANT_A.id, "PREMIUM_RECEIVED", "{parlour}: {name}, we received {amount} for {month}.");
      const placed = await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
      const allowed = await allowFixtureNotifications(await enrolFixturePhone(TENANT_A.id, MEMBER_A));
      await recordFixtureAttempt(TENANT_A.id, MEMBER_A, allowed, placed.inboxItemId);
    } finally {
      await close();
    }
  });

  const TABLES = ["MemberInboxItem", "MemberPushSubscription", "MemberPushAttempt"];

  const counts = (tenantId: string) =>
    asTenant(app, tenantId, async (q) => {
      const found: Record<string, number> = {};
      for (const table of TABLES) {
        found[table] = (await q(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n as number;
      }
      return found;
    });

  it("parlour B's staff see none of parlour A's inbox items, permissions or attempts, and change none", async () => {
    // Otherwise "B sees none" holds of an empty table.
    assert.deepEqual(await counts(TENANT_A.id), { MemberInboxItem: 1, MemberPushSubscription: 1, MemberPushAttempt: 1 });
    assert.deepEqual(await counts(TENANT_B.id), { MemberInboxItem: 0, MemberPushSubscription: 0, MemberPushAttempt: 0 });

    const changed = await asTenant(app, TENANT_B.id, async (q) => [
      (
        await q(
          `UPDATE "MemberPushSubscription"
              SET "endedAt" = now(), "endedReason" = 'OPERATOR', "endpoint" = NULL, "p256dh" = NULL, "auth" = NULL`,
        )
      ).rowCount,
      (await q(`UPDATE "MemberPushAttempt" SET "status" = 'ACCEPTED'`)).rowCount,
    ]);
    assert.deepEqual(changed, [0, 0]);

    // An inbox item is changed by nobody, in any parlour: the application
    // holds no UPDATE on it at all.
    await assert.rejects(
      () => asTenant(app, TENANT_B.id, (q) => q(`UPDATE "MemberInboxItem" SET "body" = 'Overwritten'`)),
      (e: { code?: string }) => e.code === INSUFFICIENT_PRIVILEGE,
    );
    const stillA = await asTenant(app, TENANT_A.id, async (q) => ({
      permission: (await q(`SELECT "endedAt", "endpoint" IS NOT NULL AS addressed FROM "MemberPushSubscription"`)).rows,
      attempt: (await q(`SELECT "status"::text AS status FROM "MemberPushAttempt"`)).rows,
    }));
    assert.deepEqual(stillA, { permission: [{ endedAt: null, addressed: true }], attempt: [{ status: "SKIPPED" }] });
  });
});

describe("the parlour's plans and the office's calls", () => {
  // A plan in parlour A with its member on it, and one call logged to that
  // member, who agreed to be phoned.
  let planA: string;

  before(async () => {
    planA = await asOperator(TENANT_A.id, async (q) => {
      const { rows } = await q(
        `INSERT INTO "Plan" ("id", "tenantId", "name", "tier", "monthlyPremiumCents", "benefits")
         VALUES (gen_random_uuid(), $1, 'Silver', 'SILVER', 15000, ARRAY['Standard coffin']) RETURNING "id"`,
        [TENANT_A.id],
      );
      await q(
        `UPDATE "Member"
            SET "planId" = $2, "monthlyPremiumCents" = 15000, "messagePhone" = '082 000 0001', "callConsent" = true
          WHERE "id" = $1`,
        [MEMBER_A, rows[0].id],
      );
      await q(
        `INSERT INTO "MemberCall" ("id", "tenantId", "memberId", "calledByUserId", "outcome")
         VALUES (gen_random_uuid(), $1, $2, $3, 'NO_ANSWER')`,
        [TENANT_A.id, MEMBER_A, USER_A.id],
      );
      return rows[0].id as string;
    });
  });

  const counts = (tenantId: string) =>
    asTenant(app, tenantId, async (q) => ({
      Plan: (await q(`SELECT count(*)::int AS n FROM "Plan"`)).rows[0].n as number,
      MemberCall: (await q(`SELECT count(*)::int AS n FROM "MemberCall"`)).rows[0].n as number,
    }));

  it("parlour B's staff see none of parlour A's plans or calls, and retire none of its plans", async () => {
    // Otherwise "B sees none" holds of an empty table.
    assert.deepEqual(await counts(TENANT_A.id), { Plan: 1, MemberCall: 1 });
    assert.deepEqual(await counts(TENANT_B.id), { Plan: 0, MemberCall: 0 });

    const retired = await asTenant(app, TENANT_B.id, async (q) =>
      (await q(`UPDATE "Plan" SET "retiredAt" = now() WHERE "id" = $1`, [planA])).rowCount,
    );
    assert.equal(retired, 0);
    const stillOffered = await asTenant(app, TENANT_A.id, async (q) =>
      (await q(`SELECT "retiredAt" FROM "Plan" WHERE "id" = $1`, [planA])).rows[0].retiredAt,
    );
    assert.equal(stillOffered, null);
  });

  it("refuses a plan or a call written under another parlour's id", async () => {
    await assert.rejects(
      () =>
        asTenant(app, TENANT_B.id, (q) =>
          q(
            `INSERT INTO "Plan" ("id", "tenantId", "name", "tier", "monthlyPremiumCents")
             VALUES (gen_random_uuid(), $1, 'Planted By B', 'GOLD', 22000)`,
            [TENANT_A.id],
          ),
        ),
      (e: { code?: string }) => e.code === INSUFFICIENT_PRIVILEGE,
      "Parlour B added a plan to Parlour A's list",
    );
    await assert.rejects(
      () =>
        asTenant(app, TENANT_B.id, (q) =>
          q(
            `INSERT INTO "MemberCall" ("id", "tenantId", "memberId", "calledByUserId", "outcome")
             VALUES (gen_random_uuid(), $1, $2, $3, 'REACHED')`,
            [TENANT_A.id, MEMBER_A, USER_B.id],
          ),
        ),
      (e: { code?: string }) => e.code === INSUFFICIENT_PRIVILEGE,
      "Parlour B logged a call in Parlour A's record",
    );
  });

  it("refuses putting a member on another parlour's plan, or logging a call to another parlour's member", async () => {
    // Row-level security sees only tenantId, which is B's own. The keys on
    // the pair are what know the plan and the member are A's.
    await assert.rejects(
      () => asTenant(app, TENANT_B.id, (q) => q(`UPDATE "Member" SET "planId" = $2 WHERE "id" = $1`, [MEMBER_B, planA])),
      (e: { code?: string }) => e.code === FOREIGN_KEY_VIOLATION,
    );
    await assert.rejects(
      () =>
        asTenant(app, TENANT_B.id, (q) =>
          q(
            `INSERT INTO "MemberCall" ("id", "tenantId", "memberId", "calledByUserId", "outcome")
             VALUES (gen_random_uuid(), $1, $2, $3, 'REACHED')`,
            [TENANT_B.id, MEMBER_A, USER_B.id],
          ),
        ),
      (e: { code?: string }) => e.code === FOREIGN_KEY_VIOLATION,
    );
  });
});
