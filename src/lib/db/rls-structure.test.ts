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
import {
  MEMBER_APP_GUARDS,
  MEMBER_COLUMN_GRANTS,
  PLAN_AND_CALL_GUARDS,
  TRIAL_GUARDS,
  boundaryChecks,
  businessTables,
  claimColumnProblems,
  guardProblems,
  type Query,
} from "./boundary-checks";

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
      tables.length >= 10,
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

  it("can only be erased by the operator role, or with the demo by the demo's own reset, never by the application", async () => {
    // POPIA erasure and retention are real obligations, so DELETE has to exist
    // somewhere. It exists for a person running a script as app_migrator,
    // and, since 5 November 2026, for the demo owner's reset button, whose
    // role is held to the made-up DEMO parlour by the restrictive policy
    // below. A real parlour's trail is out of a web request's reach.
    const { rows } = await app.query<{ roles: string[] }>(`
      SELECT roles::text[] AS roles FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'AuditLog'
        AND permissive = 'PERMISSIVE' AND cmd = 'DELETE'
      ORDER BY 1
    `);
    assert.deepEqual(
      rows.map((r) => r.roles.join(",")),
      ["app_demo_reset", "app_migrator"],
    );
    const demoOnly = await app.query<{ permissive: string; cmd: string; qual: string }>(`
      SELECT permissive, cmd, qual FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'AuditLog' AND policyname = 'demo_reset_only_demo'
    `);
    assert.deepEqual(demoOnly.rows, [{ permissive: "RESTRICTIVE", cmd: "ALL", qual: "app_current_tenant_is_demo()" }]);
    const appUser = await app.query<{ can: boolean }>(`SELECT has_table_privilege('app_user', '"AuditLog"', 'DELETE') AS can`);
    assert.equal(appUser.rows[0].can, false);
  });
});

describe("the role a member's own pages run as", () => {
  // app_member is not a login. The application connects as app_user and,
  // inside one transaction, becomes app_member with SET LOCAL ROLE. Each of
  // these is a way that arrangement could quietly stop meaning anything.

  it("cannot sign in, and cannot bypass row-level security", async () => {
    const { rows } = await app.query<{
      rolcanlogin: boolean;
      rolbypassrls: boolean;
      rolsuper: boolean;
    }>(`SELECT rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'app_member'`);
    assert.equal(rows.length, 1, "app_member does not exist: run db/init/01-roles.sql again");
    assert.deepEqual(rows[0], { rolcanlogin: false, rolbypassrls: false, rolsuper: false });
  });

  it("can be entered by the application, but is not inherited by it", async () => {
    // INHERIT would give every staff query the member policies' grants and,
    // worse, would make "the member role" and "the application" the same
    // thing to Postgres. SET is what lets withMember switch to it at all.
    const { rows } = await app.query<{ inherits: boolean; can_set: boolean }>(`
      SELECT m.inherit_option AS inherits, m.set_option AS can_set
      FROM pg_auth_members m
      WHERE m.roleid = to_regrole('app_member') AND m.member = to_regrole('app_user')
    `);
    assert.deepEqual(rows, [{ inherits: false, can_set: true }]);
  });

  it("cannot create tables of its own", async () => {
    const { rows } = await app.query<{ can: boolean }>(
      `SELECT has_schema_privilege('app_member', 'public', 'CREATE') AS can`,
    );
    assert.equal(rows[0].can, false);
  });

  it("holds nothing on Prisma's migration table", async () => {
    const { rows } = await app.query<{ priv: string; can: boolean }>(`
      SELECT p.priv, has_table_privilege('app_member', '_prisma_migrations', p.priv) AS can
      FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p(priv)
    `);
    assert.deepEqual(
      rows.filter((r) => r.can).map((r) => r.priv),
      [],
    );
  });

  it("cannot run any of the lookups that see past row-level security", async () => {
    // Sign-in runs as app_user. A member who could call these from their own
    // pages could try token hashes from inside the boundary.
    const { rows } = await app.query<{ proname: string }>(`
      SELECT p.proname FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'app\\_lookup\\_%'
        AND has_function_privilege('app_member', p.oid, 'EXECUTE')
    `);
    assert.deepEqual(
      rows.map((r) => r.proname),
      [],
    );
  });

  it("can add to the audit log and read back its own, but never change it", async () => {
    const { rows } = await app.query<{ priv: string; can: boolean }>(`
      SELECT p.priv, has_table_privilege('app_member', '"AuditLog"', p.priv) AS can
      FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p(priv)
    `);
    assert.deepEqual(
      rows
        .filter((r) => r.can)
        .map((r) => r.priv)
        .sort(),
      ["INSERT", "SELECT"],
    );
  });

  it("can change nothing in a member's book", async () => {
    const { rows } = await app.query<{ tbl: string; priv: string }>(`
      SELECT t.tbl, p.priv
      FROM unnest(ARRAY['Member','Dependant','PremiumEvent','Certificate','MemberStatement',
                        'MemberAccessCode','MemberDevice','MemberSession',
                        'Plan','Claim','MemberCall']) AS t(tbl)
      CROSS JOIN unnest(ARRAY['INSERT','UPDATE','DELETE']) AS p(priv)
      WHERE has_table_privilege('app_member', format('%I', t.tbl), p.priv)
         -- A column grant is a write too. DELETE has no column form.
         OR (p.priv <> 'DELETE'
             AND has_any_column_privilege('app_member', format('%I', t.tbl), p.priv))
    `);
    assert.deepEqual(rows, []);
  });

  it("reads six columns of a claim and no more, and nothing of the table as a whole", async () => {
    const { rows } = await app.query<{ column_name: string }>(`
      SELECT a.attname::text AS column_name
      FROM pg_attribute a
      WHERE a.attrelid = '"Claim"'::regclass AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege('app_member', a.attrelid, a.attnum, 'SELECT')
      ORDER BY 1
    `);
    assert.deepEqual(
      rows.map((r) => r.column_name),
      [...MEMBER_COLUMN_GRANTS.Claim],
    );
  });

  it("reports a claim column read beyond the six, a table-wide grant, a write, or one of the six gone", () => {
    const six = MEMBER_COLUMN_GRANTS.Claim.map((column_name) => ({ column_name, privileges: ["SELECT"] }));
    assert.deepEqual(claimColumnProblems([...six, { column_name: "basis", privileges: [] }], []), []);
    assert.deepEqual(
      claimColumnProblems(
        [
          ...six.filter((row) => row.column_name !== "status"),
          { column_name: "status", privileges: ["SELECT", "UPDATE"] },
          { column_name: "basis", privileges: ["SELECT"] },
          { column_name: "decidedByUserId", privileges: [] },
        ],
        ["SELECT"],
      ),
      [
        "Claim: app_member may SELECT the whole table",
        "Claim.status: app_member may UPDATE",
        "Claim.basis: app_member may SELECT",
      ],
    );
    assert.deepEqual(claimColumnProblems(six.slice(1), []), [
      `Claim.${MEMBER_COLUMN_GRANTS.Claim[0]}: app_member may not SELECT`,
    ]);
  });
});

describe("the member app's guards", () => {
  // The triggers on the inbox and notification tables call three helpers.
  // They read as the caller, under the caller's row-level security, and only
  // the application and the owner run them: a member's pages only read.
  const HELPERS = ["app_now_utc()", "app_member_app_open(uuid)", "app_message_hold_reason(uuid,uuid)"];

  const canRun = async (role: string) => {
    const { rows } = await app.query<{ helper: string; can: boolean }>(
      `SELECT h AS helper, has_function_privilege($1, h, 'EXECUTE') AS can FROM unnest($2::text[]) AS h`,
      [role, HELPERS],
    );
    return rows.filter((r) => r.can).map((r) => r.helper);
  };

  it("app_member and PUBLIC cannot run the helpers the guards use", async () => {
    assert.deepEqual(await canRun("app_member"), []);
    assert.deepEqual(await canRun("public"), []);
  });

  it("the application's role can run them, or every receipt it places would be refused", async () => {
    assert.deepEqual(await canRun("app_user"), HELPERS);
  });

  it("reports a member-app guard that is missing or switched off", () => {
    assert.deepEqual(
      guardProblems([]),
      MEMBER_APP_GUARDS.map((g) => `${g.trigger} missing`),
    );
    const all = (enabled: string) => MEMBER_APP_GUARDS.map((g) => ({ trigger_name: g.trigger, enabled }));
    assert.deepEqual(guardProblems(all("O")), []);
    assert.deepEqual(guardProblems(all("A")), []);
    // Disabled outright, or firing only for replication, which no session
    // of ours is: both are a guard that never runs.
    for (const off of ["D", "R"]) {
      const rows = all("O").map((row, index) => (index === 2 ? { ...row, enabled: off } : row));
      assert.deepEqual(guardProblems(rows), [`${MEMBER_APP_GUARDS[2].trigger} switched off`]);
    }
  });
});

describe("plans and the office's calls", () => {
  // A plan's benefit lines are held to their shape by a CHECK that calls a
  // function. A CHECK runs with the privileges of whoever is writing, so
  // the application's role has to be able to run it; nobody else does.
  const CHECK = "app_plan_benefits_shaped(text[])";

  it("app_member and PUBLIC cannot run the check a plan's benefit lines are held to", async () => {
    const { rows } = await app.query<{ member: boolean; everyone: boolean }>(
      `SELECT has_function_privilege('app_member', $1, 'EXECUTE') AS member,
              has_function_privilege('public', $1, 'EXECUTE') AS everyone`,
      [CHECK],
    );
    assert.deepEqual(rows[0], { member: false, everyone: false });
  });

  it("the application's role can run it, or every plan the office saves would be refused", async () => {
    const { rows } = await app.query<{ can: boolean }>(
      `SELECT has_function_privilege('app_user', $1, 'EXECUTE') AS can`,
      [CHECK],
    );
    assert.equal(rows[0].can, true);
  });

  it("reports a plan or call guard that is missing or switched off", () => {
    assert.deepEqual(
      guardProblems([], PLAN_AND_CALL_GUARDS),
      PLAN_AND_CALL_GUARDS.map((g) => `${g.trigger} missing`),
    );
    const rows = PLAN_AND_CALL_GUARDS.map((g, index) => ({ trigger_name: g.trigger, enabled: index === 0 ? "D" : "O" }));
    assert.deepEqual(guardProblems(rows, PLAN_AND_CALL_GUARDS), [`${PLAN_AND_CALL_GUARDS[0].trigger} switched off`]);
  });
});

describe("the trial parlour", () => {
  it("reports a trial guard that is missing or switched off", () => {
    assert.deepEqual(
      guardProblems([], TRIAL_GUARDS),
      TRIAL_GUARDS.map((g) => `${g.trigger} missing`),
    );
    const rows = TRIAL_GUARDS.map((g, index) => ({ trigger_name: g.trigger, enabled: index === 0 ? "D" : "O" }));
    assert.deepEqual(guardProblems(rows, TRIAL_GUARDS), [`${TRIAL_GUARDS[0].trigger} switched off`]);
  });

  it("the member role can read and write nothing of a trial's scenario tags", async () => {
    // A scenario label ("Missed last month, may be phoned") is standing
    // wording a member must never see, which is why the tags are a table of
    // their own and not a column on Member, which the role reads in full.
    const { rows } = await app.query<{ priv: string; table_wide: boolean; any_column: boolean }>(`
      SELECT p.priv,
             has_table_privilege('app_member', '"TrialAccountHolder"', p.priv) AS table_wide,
             -- DELETE has no column form.
             CASE WHEN p.priv = 'DELETE' THEN false
                  ELSE has_any_column_privilege('app_member', '"TrialAccountHolder"', p.priv) END AS any_column
      FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p(priv)
    `);
    assert.deepEqual(
      rows.filter((r) => r.table_wide || r.any_column).map((r) => r.priv),
      [],
    );
    assert.equal(rows.length, 4);
  });
});
