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
  MEMBER_B,
  appPool,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
  asTenant,
} from "./test-support";

/** Postgres raises this when a row fails a policy's WITH CHECK. */
const INSUFFICIENT_PRIVILEGE = "42501";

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
