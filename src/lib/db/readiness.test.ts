/**
 * Whether a database is ready for the application, and what the check says
 * when it is not.
 *
 * The first suite needs no database: it hands `judge` the answers a
 * database would give. The last asks the local one for real.
 *
 *   npx tsx --test src/lib/db/readiness.test.ts
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { Prisma } from "@/generated/prisma/client";
import { boundaryChecks, LOOKUPS, type Query } from "./boundary-checks";
import {
  connectionTarget,
  judge,
  readFacts,
  refusedConnection,
  type DatabaseFacts,
} from "./readiness";
import { appPool } from "./test-support";

const TABLES = ["Tenant", "User", "Member"];

/** A database with everything in place. Each test spoils one thing. */
function ready(): DatabaseFacts {
  return {
    connectedAs: "app_user",
    database: "postgres",
    roles: [
      { name: "app_migrator", superuser: false, bypassesRls: false },
      { name: "app_user", superuser: false, bypassesRls: false },
    ],
    memberRole: {
      canLogin: false,
      superuser: false,
      bypassesRls: false,
      appUserInherits: false,
      appUserCanSwitch: true,
      canCreateTables: false,
      runsLookups: [],
    },
    demoResetRole: {
      canLogin: false,
      superuser: false,
      bypassesRls: false,
      appUserInherits: false,
      appUserCanSwitch: true,
      canCreateTables: false,
      runsLookups: [],
    },
    canCreateTables: false,
    tables: [...TABLES],
    onMigrationTable: [],
    installer: {
      owner: "postgres",
      ownerSeesPastRls: true,
      securityDefiner: true,
      publicCanRun: false,
      migratorCanRun: true,
      othersCanRun: [],
    },
    boundary: boundaryChecks.map((check) => ({
      id: check.id,
      name: check.name,
      consequence: check.consequence,
      offenders: [],
    })),
    probes: LOOKUPS.map((name) => ({ name, refused: null })),
  };
}

const failing = (facts: DatabaseFacts) =>
  judge(facts, TABLES)
    .findings.filter((finding) => !finding.ok)
    .map((finding) => `${finding.what} :: ${finding.found}`);

describe("judging a database", () => {
  it("says a database with everything in place is ready, with nothing left to do", () => {
    const verdict = judge(ready(), TABLES);
    assert.equal(verdict.ready, true);
    assert.equal(verdict.next, null);
    assert.deepEqual(failing(ready()), []);
  });

  it("says to run the roles file when app_migrator and the installer are not there", () => {
    // The hosted database as the handover notes describe it: app_user was
    // made by hand, and nothing else.
    const facts = ready();
    facts.roles = [{ name: "app_user", superuser: false, bypassesRls: false }];
    facts.installer = null;
    facts.tables = [];
    facts.probes = LOOKUPS.map((name) => ({ name, refused: `function ${name}(unknown) does not exist` }));

    const verdict = judge(facts, TABLES);
    assert.equal(verdict.ready, false);
    assert.match(verdict.next ?? "", /db\/hosted\/01-roles\.sql/);
    assert.ok(failing(facts).some((line) => line.includes("app_migrator does not exist")));
    assert.ok(failing(facts).some((line) => line.includes("app_install_auth_lookup does not exist")));
  });

  it("says to run the migrations when the roles are right and the tables are not there", () => {
    const facts = ready();
    facts.tables = [];
    facts.probes = LOOKUPS.map((name) => ({ name, refused: "does not exist" }));

    const verdict = judge(facts, TABLES);
    assert.equal(verdict.ready, false);
    assert.match(verdict.next ?? "", /Run the migrations/);
    assert.ok(failing(facts).some((line) => line.includes("(0 of 3)") && line.includes("none of them exist")));
  });

  it("does not tick the boundary on a database that has no tables to check it on", () => {
    // Every "every table ..." check is true of nothing. A row of ticks
    // there would say the boundary holds where there is none.
    const facts = ready();
    facts.tables = [];

    const lines = judge(facts, TABLES).findings;
    assert.equal(lines.some((line) => line.what.startsWith("Every table has row-level security")), false);
    const boundary = lines.find((line) => line.what === "The tenant boundary holds on every table");
    assert.equal(boundary?.ok, false);
  });

  it("names the tables that are missing when only some migrations have run", () => {
    const facts = ready();
    facts.tables = ["Tenant", "User"];
    assert.ok(failing(facts).some((line) => line.includes("(2 of 3)") && line.includes("missing: Member")));
  });

  it("names a table somebody else made", () => {
    const facts = ready();
    facts.tables = [...TABLES, "profiles"];
    assert.ok(failing(facts).some((line) => line.includes("does not know") && line.includes("profiles")));
  });

  it("is not ready when the role serving requests could switch row-level security off", () => {
    const facts = ready();
    facts.roles = [
      { name: "app_migrator", superuser: false, bypassesRls: false },
      { name: "app_user", superuser: false, bypassesRls: true },
    ];
    assert.equal(judge(facts, TABLES).ready, false);
    assert.ok(failing(facts).some((line) => line.includes("app_user has BYPASSRLS")));
  });

  it("says to run the roles file when the member role is not there", () => {
    // A database set up before the member app: the roles file has to be
    // run again before the migration that grants the member role anything.
    const facts = ready();
    facts.memberRole = null;
    const verdict = judge(facts, TABLES);
    assert.equal(verdict.ready, false);
    assert.match(verdict.next ?? "", /db\/hosted\/01-roles\.sql/);
    assert.ok(failing(facts).some((line) => line.includes("app_member does not exist")));
  });

  it("is not ready when app_user inherits the member role, which would empty every staff page", () => {
    const facts = ready();
    facts.memberRole = { ...facts.memberRole!, appUserInherits: true };
    assert.equal(judge(facts, TABLES).ready, false);
    assert.ok(failing(facts).some((line) => line.includes("app_user inherits it")));
  });

  it("is not ready when the member role can sign in, see past the boundary, or run a lookup", () => {
    const facts = ready();
    facts.memberRole = {
      ...facts.memberRole!,
      canLogin: true,
      bypassesRls: true,
      runsLookups: ["app_lookup_member_device"],
    };
    const line = failing(facts).find((entry) => entry.startsWith("app_member exists"));
    assert.ok(line?.includes("it can sign in"));
    assert.ok(line?.includes("it has BYPASSRLS"));
    assert.ok(line?.includes("it may run app_lookup_member_device"));
  });

  it("says to run the roles file when the demo-reset role is not there", () => {
    const facts = ready();
    facts.demoResetRole = null;
    const verdict = judge(facts, TABLES);
    assert.equal(verdict.ready, false);
    assert.match(verdict.next ?? "", /db\/hosted\/01-roles\.sql/);
    assert.ok(failing(facts).some((line) => line.includes("app_demo_reset does not exist")));
  });

  it("is not ready when app_user inherits the demo-reset role, which would empty every real parlour's pages", () => {
    const facts = ready();
    facts.demoResetRole = { ...facts.demoResetRole!, appUserInherits: true };
    assert.equal(judge(facts, TABLES).ready, false);
    assert.ok(failing(facts).some((line) => line.startsWith("app_demo_reset exists") && line.includes("app_user inherits it")));
  });

  it("is not ready when app_user cannot switch into the member role", () => {
    const facts = ready();
    facts.memberRole = { ...facts.memberRole!, appUserCanSwitch: null, appUserInherits: null };
    assert.ok(failing(facts).some((line) => line.includes("app_user cannot switch into it")));
  });

  it("is not ready when the check is run as any role but app_user, and says which", () => {
    const facts = ready();
    facts.connectedAs = "postgres";
    const verdict = judge(facts, TABLES);
    assert.equal(verdict.ready, false);
    assert.match(verdict.next ?? "", /app_user connection string/);
    assert.ok(failing(facts).some((line) => line.includes("connected as postgres")));
  });

  it("names every role but app_migrator that may run the installer", () => {
    const facts = ready();
    facts.installer = { ...facts.installer!, othersCanRun: ["anon", "authenticated"] };
    assert.ok(failing(facts).some((line) => line.includes("anon may run it; authenticated may run it")));
  });

  it("repeats the database's own words when a lookup is refused, and points at the grant", () => {
    const facts = ready();
    facts.probes = [
      { name: "app_lookup_user_for_login", refused: "permission denied for table User" },
      ...LOOKUPS.slice(1).map((name) => ({ name, refused: null })),
    ];
    const verdict = judge(facts, TABLES);
    assert.equal(verdict.ready, false);
    assert.ok(failing(facts).some((line) => line.includes("app_lookup_user_for_login: permission denied for table User")));
    assert.match(verdict.next ?? "", /20261003090000/);
  });

  it("carries a boundary check's offenders and what they mean into the line", () => {
    const facts = ready();
    facts.boundary[0] = { ...facts.boundary[0], offenders: ["Member"] };
    const line = judge(facts, TABLES).findings.find((finding) => !finding.ok);
    assert.equal(line?.found, "Member");
    assert.equal(line?.means, boundaryChecks[0].consequence);
  });

  it("is not ready when a check could not be run at all", () => {
    const facts = ready();
    facts.boundary[1] = { ...facts.boundary[1], offenders: ["could not be checked: permission denied"] };
    assert.equal(judge(facts, TABLES).ready, false);
  });
});

describe("the connection string the check is given", () => {
  it("is refused when it is the schema owner's or the service role's", () => {
    assert.match(refusedConnection("postgresql://app_migrator:x@localhost:5435/funeral_suite") ?? "", /app_migrator/);
    assert.match(refusedConnection("postgresql://service_role:x@db.example.invalid/postgres") ?? "", /service_role/);
    assert.equal(refusedConnection("postgresql://app_user:x@localhost:5435/funeral_suite"), null);
  });

  it("is described by role, host and database, and never with its password", () => {
    const target = connectionTarget(
      "postgresql://app_user.projectref:s3cret-not-shown@pooler.example.invalid:6543/postgres?sslmode=require",
    );
    assert.equal(target, "app_user.projectref at pooler.example.invalid:6543, database postgres");
    assert.equal(target.includes("s3cret"), false);
  });
});

describe("the local database", () => {
  let pool: Pool | undefined;

  after(async () => {
    await pool?.end();
  });

  it("is ready, asked as app_user through read-only transactions", async () => {
    pool = appPool();
    const client = await pool.connect();
    const q: Query = async (sql, params) => {
      await client.query("BEGIN TRANSACTION READ ONLY");
      try {
        return await client.query(sql, params);
      } finally {
        await client.query("ROLLBACK");
      }
    };
    try {
      const facts = await readFacts(q);
      const verdict = judge(facts, Object.values(Prisma.ModelName));
      assert.deepEqual(
        verdict.findings.filter((finding) => !finding.ok),
        [],
      );
      assert.equal(verdict.ready, true);
      assert.equal(facts.connectedAs, "app_user");
    } finally {
      client.release();
    }
  });
});
