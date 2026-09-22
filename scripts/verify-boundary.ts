/**
 * Prove that the tenant boundary catches its own removal.
 *
 *   npm run verify:boundary
 *
 * WHY THIS EXISTS
 *
 * A passing test suite tells you the boundary holds today. It does not tell
 * you the suite would notice if the boundary were gone — and a security test
 * that cannot fail is worse than no test, because it is believed.
 *
 * That was verified once by hand, and a verification done once by hand is a
 * claim in a document by the following month. `../edu-portal` makes the same
 * argument for read-only health checks over stale lists: if it matters, make
 * it runnable.
 *
 * So: each break below is a plausible mistake — the shortcut somebody takes at
 * 11pm to clear a permissions error. Each is applied for real, checked with
 * the same code rls-structure.test.ts runs, and rolled back.
 *
 * WHAT IT DOES AND DOES NOT COVER
 *
 * Every break runs inside a transaction that always ends in ROLLBACK. Postgres
 * has transactional DDL, so a dropped policy or an added table is undone
 * completely; nothing is ever committed, even when the script fails partway.
 *
 * The consequence of that is that these are *structural* checks only — the
 * uncommitted break is invisible to any other connection, so this cannot also
 * demonstrate rows crossing between parlours. rls-isolation.test.ts does that,
 * against a committed schema.
 */
import { Pool, type PoolClient } from "pg";
import { boundaryChecks, checkById, type Query } from "../src/lib/db/boundary-checks";

type Break = {
  /** Reads as a sentence: "catches <name>". */
  name: string;
  /** Why somebody would plausibly do this. */
  motive: string;
  sql: string[];
  /** The check that must notice, and the item it must name. */
  expect: { check: string; offender: string };
};

const TENANT_CONDITION = `"tenantId" = app_current_tenant()`;

const BREAKS: Break[] = [
  {
    name: "FORCE ROW LEVEL SECURITY being dropped from a table",
    motive: "a migration that needed to backfill data and hit a policy",
    sql: [`ALTER TABLE "Member" NO FORCE ROW LEVEL SECURITY`],
    expect: { check: "rls-forced", offender: "Member" },
  },
  {
    name: "a new table shipped with no policy at all",
    motive: "Phase 2 adding Claim in a hurry, without reading migration 0002",
    sql: [`CREATE TABLE "Claim" ("id" uuid PRIMARY KEY, "tenantId" uuid NOT NULL)`],
    expect: { check: "rls-enabled", offender: "Claim" },
  },
  {
    name: "the tenant policy being made PERMISSIVE instead of RESTRICTIVE",
    motive: "a feature to share members across branches of one group",
    sql: [
      `DROP POLICY tenant_isolation ON "Member"`,
      `CREATE POLICY tenant_isolation ON "Member" AS PERMISSIVE
         USING (${TENANT_CONDITION}) WITH CHECK (${TENANT_CONDITION})`,
    ],
    expect: { check: "policy-restrictive", offender: "Member" },
  },
  {
    name: "the tenant policy being scoped TO app_user, exempting the owner",
    motive: "the operator role could not provision a parlour, so it was exempted",
    sql: [
      `DROP POLICY tenant_isolation ON "Member"`,
      `CREATE POLICY tenant_isolation ON "Member" AS RESTRICTIVE TO app_user
         USING (${TENANT_CONDITION}) WITH CHECK (${TENANT_CONDITION})`,
    ],
    expect: { check: "policy-binds-all-roles", offender: "Member" },
  },
  {
    name: "the policy condition being replaced with USING (true)",
    motive: "debugging why a query returned nothing, and never putting it back",
    sql: [
      `DROP POLICY tenant_isolation ON "Member"`,
      `CREATE POLICY tenant_isolation ON "Member" AS RESTRICTIVE
         USING (true) WITH CHECK (true)`,
    ],
    expect: { check: "policy-consults-context", offender: "Member" },
  },
  {
    name: "writes going unchecked while reads stay filtered",
    motive: "an insert kept failing, so WITH CHECK was loosened to (true)",
    sql: [
      `DROP POLICY tenant_isolation ON "Member"`,
      `CREATE POLICY tenant_isolation ON "Member" AS RESTRICTIVE
         USING (${TENANT_CONDITION}) WITH CHECK (true)`,
    ],
    expect: { check: "policy-checks-writes", offender: "Member" },
  },
];

function loadEnv(): void {
  if (!process.env.MIGRATE_DATABASE_URL) {
    try {
      process.loadEnvFile();
    } catch {
      // CI supplies real environment variables and has no .env file.
    }
  }
}

const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

/** Applies a break, runs the expected check, and always rolls back. */
async function attempt(client: PoolClient, b: Break): Promise<string | null> {
  const q: Query = (sql, params) => client.query(sql, params);

  await client.query("BEGIN");
  try {
    for (const statement of b.sql) await client.query(statement);

    const check = checkById(b.expect.check);
    const offenders = await check.offenders(q);

    if (offenders.length === 0) {
      return `${check.id} found nothing. The break was applied and went unnoticed.`;
    }
    if (!offenders.some((o) => o.includes(b.expect.offender))) {
      return `${check.id} fired, but named ${JSON.stringify(offenders)} rather than ${b.expect.offender}.`;
    }
    return null;
  } finally {
    // Always. Including when a check threw — nothing here is ever committed.
    await client.query("ROLLBACK");
  }
}

async function main(): Promise<void> {
  loadEnv();

  if (process.env.NODE_ENV === "production") {
    // It only ever rolls back, but a script that deliberately drops security
    // policies has no business running against production even so.
    throw new Error("verify:boundary does not run with NODE_ENV=production.");
  }

  const pool = new Pool({ connectionString: process.env.MIGRATE_DATABASE_URL });
  const client = await pool.connect();
  let failures = 0;

  try {
    const who = await client.query<{ current_user: string }>(`SELECT current_user`);
    console.log(
      `\nVerifying the tenant boundary notices its own removal.` +
        `\nConnected as ${who.rows[0].current_user}. Every break is rolled back; nothing is committed.\n`,
    );

    // Establish the baseline first. If the boundary is already broken, a check
    // firing proves nothing at all — it was going to fire anyway.
    const q: Query = (sql, params) => client.query(sql, params);
    const preexisting: string[] = [];
    for (const check of boundaryChecks) {
      const offenders = await check.offenders(q);
      if (offenders.length > 0) preexisting.push(`${check.id}: ${offenders.join(", ")}`);
    }

    if (preexisting.length > 0) {
      console.error(red("The boundary is already broken, so this proves nothing:\n"));
      for (const p of preexisting) console.error(`  ${p}`);
      console.error(`\nRun 'npm run db:reset' and try again.\n`);
      process.exitCode = 1;
      return;
    }
    console.log(`${green("baseline")}  all ${boundaryChecks.length} checks clean\n`);

    for (const b of BREAKS) {
      const problem = await attempt(client, b);
      if (problem) {
        failures += 1;
        console.log(`${red("UNCAUGHT")}  ${b.name}`);
        console.log(`          ${problem}\n`);
      } else {
        console.log(`${green("caught")}    ${b.name}`);
        console.log(dim(`          ${b.motive}`));
        console.log(dim(`          by: ${checkById(b.expect.check).name}\n`));
      }
    }

    // Belt and braces: confirm the rollbacks actually happened.
    const after: string[] = [];
    for (const check of boundaryChecks) {
      const offenders = await check.offenders(q);
      if (offenders.length > 0) after.push(`${check.id}: ${offenders.join(", ")}`);
    }
    if (after.length > 0) {
      failures += 1;
      console.error(red(`\nA break survived the rollback — the database is dirty:\n`));
      for (const a of after) console.error(`  ${a}`);
      console.error(`\nRun 'npm run db:reset'.\n`);
    }

    if (failures === 0) {
      console.log(
        green(`${BREAKS.length} of ${BREAKS.length} breaks caught.`) +
          ` The suite would fail if the boundary were removed.\n`,
      );
    } else {
      console.error(red(`${failures} break(s) went uncaught. The suite is not protecting you.\n`));
      process.exitCode = 1;
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
