/**
 * The one delete order that removes a whole parlour, held to the catalogue:
 * every table with a tenantId is in it, and every table comes before the
 * tables it names. A table added later without a place here fails this
 * test, rather than a trial's teardown or the showcase's reseed stopping on
 * a foreign key halfway through.
 *
 *   npx tsx --test src/lib/db/tenant-rows.test.ts
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { TENANT_DELETE_ORDER, deleteTenantRows } from "./tenant-rows";
import {
  MEMBER_A,
  TENANT_A,
  TENANT_T,
  adminPool,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTrialFixture,
  seedTwoTenants,
} from "./test-support";

before(async () => {
  await seedTwoTenants();
  await seedTrialFixture();
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
});

describe("removing a whole parlour", () => {
  it("deletes every table that has a tenantId column, children before the tables they name", async () => {
    // As the operator, which owns every table: information_schema lists
    // only the tables the asking role holds something on, and the owner
    // holds everything.
    const columns = await adminPool().query<{ table_name: string }>(`
      SELECT c.table_name::text AS table_name
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'tenantId' AND t.table_type = 'BASE TABLE'
      ORDER BY 1
    `);
    const withTenant = columns.rows.map((r) => r.table_name);
    assert.ok(withTenant.length >= 40, `only ${withTenant.length} tables carry tenantId: has the migration run?`);
    assert.equal(new Set(TENANT_DELETE_ORDER).size, TENANT_DELETE_ORDER.length, "a table is listed twice");
    assert.deepEqual([...TENANT_DELETE_ORDER].sort(), withTenant);

    // Every foreign key between two of them, a table naming itself left out.
    const keys = await adminPool().query<{ child: string; parent: string; name: string }>(`
      SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent, c.conname::text AS name
      FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = 'public' AND c.contype = 'f' AND c.conrelid <> c.confrelid
    `);
    const position = (table: string) => TENANT_DELETE_ORDER.indexOf(table.replace(/^"|"$/g, ""));
    const late = keys.rows
      .filter((key) => position(key.parent) !== -1)
      .filter((key) => position(key.child) > position(key.parent))
      .map((key) => `${key.name}: ${key.child} is deleted after ${key.parent}, which it names`);
    assert.deepEqual(late, []);
    // Everything names the parlour, which goes last of all, by its id.
    assert.ok(keys.rows.some((key) => key.parent === '"Tenant"'));
    assert.equal(TENANT_DELETE_ORDER.includes("Tenant"), false);
  });

  it("removes one parlour and says how many rows went from each table, and leaves another parlour as it was", async () => {
    const deleted = await asOperator(TENANT_T.id, (q) => deleteTenantRows(q, TENANT_T.id));
    const removed = Object.fromEntries(Object.entries(deleted).filter(([, n]) => n > 0));
    assert.deepEqual(removed, {
      MessageSettings: 1,
      TenantBranding: 1,
      TrialAccountHolder: 1,
      Member: 1,
      User: 1,
      Tenant: 1,
    });
    // Asked again, the parlour is absent and nothing is deleted.
    const again = await asOperator(TENANT_T.id, (q) => deleteTenantRows(q, TENANT_T.id));
    assert.equal(Object.values(again).reduce((sum, n) => sum + n, 0), 0);
    const stillThere = await asOperator(TENANT_A.id, async (q) =>
      (await q(`SELECT "id" FROM "Member" WHERE "id" = $1`, [MEMBER_A])).rowCount,
    );
    assert.equal(stillThere, 1);
  });
});
