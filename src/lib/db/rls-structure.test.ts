/**
 * The tenant boundary, checked against the database catalogue rather than
 * against behaviour.
 *
 *   npx tsx --test src/lib/db/rls-structure.test.ts
 *
 * WHY THIS FILE IS THE ONE THAT EARNS ITS KEEP
 *
 * rls-isolation.test.ts proves the boundary holds on the tables somebody
 * remembered to write a test for. This file proves it holds on every table
 * that exists — including the one added in Phase 2 by somebody in a hurry who
 * did not read migration 0002's comments.
 *
 * The checks themselves live in boundary-checks.ts, because
 * `npm run verify:boundary` breaks the boundary on purpose and asserts these
 * exact checks catch it. One implementation, two consumers, no drift.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { appPool } from "./test-support";
import { boundaryChecks, businessTables, type Query } from "./boundary-checks";

let app: Pool;
let q: Query;

before(() => {
  app = appPool();
  q = (sql, params) => app.query(sql, params);
});

after(async () => {
  await app.end();
});

describe("every table in the database", () => {
  it("is one this test knows about", async () => {
    // A sanity check on the checker: if the catalogue query ever returns
    // nothing, every assertion below passes vacuously and the suite goes green
    // while proving nothing at all.
    const tables = await businessTables(q);
    assert.ok(
      tables.length >= 6,
      `only found ${tables.length} tables — has the migration run? (npm run db:deploy)`,
    );
  });

  for (const check of boundaryChecks) {
    it(check.name, async () => {
      assert.deepEqual(await check.offenders(q), [], check.consequence);
    });
  }
});

describe("the role the application connects as", () => {
  it("cannot bypass row-level security", async () => {
    const { rows } = await app.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
      `SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'app_user'`,
    );
    assert.equal(rows.length, 1, "app_user does not exist");
    assert.equal(rows[0].rolbypassrls, false);
    assert.equal(rows[0].rolsuper, false);
  });

  it("is the role these tests are actually running as", async () => {
    // Otherwise every assertion in rls-isolation.test.ts passes for the wrong
    // reason, and the suite is green while the boundary is untested.
    const { rows } = await app.query<{ current_user: string }>(`SELECT current_user`);
    assert.equal(rows[0].current_user, "app_user");
  });

  it("cannot create tables of its own", async () => {
    const { rows } = await app.query<{ can: boolean }>(
      `SELECT has_schema_privilege('app_user', 'public', 'CREATE') AS can`,
    );
    assert.equal(
      rows[0].can,
      false,
      "app_user can create a table, and it would own it — exempt from FORCE",
    );
  });

  it("holds nothing at all on Prisma's migration table", async () => {
    const { rows } = await app.query<{ priv: string; can: boolean }>(`
      SELECT p.priv, has_table_privilege('app_user', '_prisma_migrations', p.priv) AS can
      FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p(priv)
    `);
    assert.deepEqual(
      rows.filter((r) => r.can).map((r) => r.priv),
      [],
    );
  });
});

describe("the audit log", () => {
  it("can be written to and read, but never changed", async () => {
    const { rows } = await app.query<{ priv: string; can: boolean }>(`
      SELECT p.priv, has_table_privilege('app_user', '"AuditLog"', p.priv) AS can
      FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p(priv)
    `);
    const granted = rows
      .filter((r) => r.can)
      .map((r) => r.priv)
      .sort();

    assert.deepEqual(granted, ["INSERT", "SELECT"]);
  });

  it("has no policy permitting an update, for any role at all", async () => {
    // The grant above is the first barrier and only binds app_user. This is
    // the second, and it binds the owner too: correcting an entry means
    // appending a correction, never rewriting one.
    const { rows } = await app.query<{ policyname: string; cmd: string; roles: string[] }>(`
      SELECT policyname, cmd, roles::text[] AS roles FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'AuditLog'
        AND permissive = 'PERMISSIVE'
        AND cmd IN ('UPDATE', 'ALL')
    `);
    assert.deepEqual(
      rows.map((r) => `${r.policyname}:${r.cmd}:${r.roles}`),
      [],
    );
  });

  it("can only be erased by the operator role, never by the application", async () => {
    // POPIA erasure and retention are real obligations, so DELETE has to exist
    // somewhere. It exists for a person running a script as app_migrator, and
    // nowhere a web request can reach.
    const { rows } = await app.query<{ roles: string[] }>(`
      SELECT roles::text[] AS roles FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'AuditLog'
        AND permissive = 'PERMISSIVE' AND cmd = 'DELETE'
    `);
    assert.deepEqual(
      rows.map((r) => r.roles.join(",")),
      ["app_migrator"],
    );
  });
});
