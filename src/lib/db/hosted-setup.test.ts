/**
 * The files a hosted database is set up from, held to the ones the local
 * database is built from. No database needed.
 *
 * `npm run prove:hosted-setup` runs them. This says they have not drifted.
 *
 *   npx tsx --test src/lib/db/hosted-setup.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import {
  grantProblems,
  LOOKUP_TABLES,
  LOOKUPS,
  lookupProblems,
  MEMBER_COLUMN_GRANTS,
  MEMBER_GRANTS,
  memberIsolationProblems,
  type LookupRow,
  type MemberPolicyRow,
} from "./boundary-checks";

const local = readFileSync("db/init/01-roles.sql", "utf8");
const hosted = readFileSync("db/hosted/01-roles.sql", "utf8");
// Every migration, in order. A lookup installed later grants its own
// table in the migration that installs it, not in 20261003090000.
const migrations = readdirSync("prisma/migrations", { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()
  .map((name) => readFileSync(`prisma/migrations/${name}/migration.sql`, "utf8"))
  .join("\n");

function installerBlock(file: string): string {
  const start = file.indexOf("-- >>> lookup installer");
  const end = file.indexOf("-- <<< lookup installer");
  assert.ok(start >= 0 && end > start, "the lookup installer markers are missing");
  return file.slice(start, end).replace(/\r\n/g, "\n");
}

describe("the hosted roles file", () => {
  it("installs the same lookup installer as the local one, character for character", () => {
    assert.equal(installerBlock(hosted), installerBlock(local));
  });

  it("allows the installer to make the lookups the code checks, and no other function", () => {
    // The installer's own allowlist, read out of the SQL. A new lookup
    // added to the code and not to the installer fails every migration that
    // tries to install it; one added here and not to the code is a function
    // nobody is checking.
    const allowed = /app_lookup_\(([a-z_|]+)\)/.exec(installerBlock(local))?.[1].split("|") ?? [];
    assert.deepEqual(
      allowed.map((name) => `app_lookup_${name}`).sort(),
      [...LOOKUPS].sort(),
    );
  });

  it("holds no password", () => {
    // Statements only: the comments explain at length why there is none.
    const statements = hosted
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    assert.equal(/password/i.test(statements), false);
  });

  it("is plain ASCII, so Windows PowerShell can pipe it without changing a character", () => {
    const strange = [...hosted].filter((character) => character.charCodeAt(0) > 127);
    assert.deepEqual(strange, []);
  });

  it("makes the member role in both files, never inherited by app_user", () => {
    // Without INHERIT FALSE the member role's policies would bind app_user
    // too, and every staff page of the book would come back empty.
    for (const file of [local, hosted]) {
      assert.match(file, /GRANT app_member TO app_user WITH INHERIT FALSE, SET TRUE;/);
      assert.match(file, /GRANT USAGE ON SCHEMA public TO app_member;/);
    }
    assert.match(local, /CREATE ROLE app_member NOLOGIN\s/);
    assert.match(hosted, /CREATE ROLE app_member NOLOGIN;/);
  });

  it("grants the member role only when it is not already so, which a second run and CI both need", () => {
    // CI makes app_member as the superuser before proving this file as an
    // admin that holds no right to grant it. An unconditional GRANT there
    // is refused, and so the guard is not decoration.
    const statements = hosted
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    const grant = statements.indexOf("GRANT app_member TO app_user");
    const guard = statements.lastIndexOf("IF NOT EXISTS", grant);
    assert.ok(guard >= 0 && grant > guard, "the grant is not inside an IF NOT EXISTS");
    assert.match(statements.slice(guard, grant), /pg_auth_members/);
  });

  it("leaves the database's owner, the schema's owner and PUBLIC alone", () => {
    const statements = hosted
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    assert.equal(/ALTER\s+DATABASE/i.test(statements), false);
    assert.equal(/ALTER\s+SCHEMA/i.test(statements), false);
    assert.equal(/ON\s+(DATABASE|SCHEMA)\s+\S+\s+FROM\s+PUBLIC/i.test(statements), false);
    assert.equal(/ALTER\s+DEFAULT\s+PRIVILEGES/i.test(statements), false);
  });
});

describe("the grant that lets the lookups read", () => {
  it("is made for exactly the tables the lookups read", () => {
    const granted = [...migrations.matchAll(/^SELECT app_let_lookups_read\('([^']+)'\);$/gm)].map((match) => match[1]);
    assert.deepEqual([...granted].sort(), [...LOOKUP_TABLES].sort());
  });

  it("is the one grant to another role the boundary allows, and only as SELECT on those tables", () => {
    const rows = [
      { table_name: "User", grantee: "postgres", privileges: ["SELECT"] },
      { table_name: "Session", grantee: "app_user", privileges: ["DELETE", "INSERT", "SELECT", "UPDATE"] },
      { table_name: "User", grantee: "postgres", privileges: ["SELECT", "UPDATE"] },
      { table_name: "Member", grantee: "postgres", privileges: ["SELECT"] },
      { table_name: "User", grantee: "anon", privileges: ["SELECT"] },
      { table_name: "Member", grantee: "PUBLIC", privileges: ["SELECT"] },
      { table_name: "_prisma_migrations", grantee: "postgres", privileges: ["SELECT"] },
    ];
    assert.deepEqual(grantProblems(rows, "postgres"), [
      "User -> postgres (SELECT, UPDATE)",
      "Member -> postgres (SELECT)",
      "User -> anon (SELECT)",
      "Member -> PUBLIC (SELECT)",
    ]);
  });

  it("allows the member role exactly what it was given, and reports anything more whole", () => {
    const rows = [
      ...Object.entries(MEMBER_GRANTS).map(([table_name, privileges]) => ({
        table_name,
        grantee: "app_member",
        privileges: [...privileges],
      })),
      { table_name: "Case", grantee: "app_member", privileges: ["SELECT"] },
      { table_name: "PremiumEvent", grantee: "app_member", privileges: ["SELECT", "UPDATE"] },
      { table_name: "AuditLog", grantee: "app_member", privileges: ["DELETE", "INSERT", "SELECT"] },
      { table_name: "Member.fullName", grantee: "app_member", privileges: ["UPDATE"] },
      { table_name: "User.passwordHash", grantee: "PUBLIC", privileges: ["SELECT"] },
      // A claim's status and dates are the member's to read; its basis and
      // a write to its status are not.
      ...MEMBER_COLUMN_GRANTS.Claim.map((column) => ({
        table_name: `Claim.${column}`,
        grantee: "app_member",
        privileges: ["SELECT"],
      })),
      { table_name: "Claim.basis", grantee: "app_member", privileges: ["SELECT"] },
      { table_name: "Claim.status", grantee: "app_member", privileges: ["SELECT", "UPDATE"] },
    ];
    assert.deepEqual(grantProblems(rows, "postgres"), [
      "Case -> app_member (SELECT)",
      "PremiumEvent -> app_member (SELECT, UPDATE)",
      "AuditLog -> app_member (DELETE, INSERT, SELECT)",
      "Member.fullName -> app_member (UPDATE)",
      "User.passwordHash -> PUBLIC (SELECT)",
      "Claim.basis -> app_member (SELECT)",
      "Claim.status -> app_member (SELECT, UPDATE)",
    ]);
  });

  it("allows nobody when there is no installer to own the lookups", () => {
    const rows = [{ table_name: "User", grantee: "postgres", privileges: ["SELECT"] }];
    assert.deepEqual(grantProblems(rows, null), ["User -> postgres (SELECT)"]);
  });
});

describe("the lookups, as the catalogue describes them", () => {
  const sound = (name: string): LookupRow => ({
    name,
    security_definer: true,
    config: ["search_path=public"],
    owner: "postgres",
    owner_sees_past_rls: true,
    app_user_exec: true,
    public_exec: false,
    others_exec: [],
  });

  it("have nothing wrong with them when each is owned, pinned and granted as it should be", () => {
    assert.deepEqual(lookupProblems(LOOKUPS.map(sound)), []);
  });

  it("name every other role that may run one, because a lookup returns a password hash", () => {
    const rows = LOOKUPS.map(sound);
    rows[0] = { ...rows[0], others_exec: ["anon", "authenticated"] };
    assert.deepEqual(lookupProblems(rows), [
      "app_lookup_user_for_login executable by anon",
      "app_lookup_user_for_login executable by authenticated",
    ]);
  });

  it("accept an owner that sees past row-level security without being a superuser, and no other", () => {
    const rows = LOOKUPS.map(sound);
    rows[1] = { ...rows[1], owner: "app_migrator", owner_sees_past_rls: false };
    assert.deepEqual(lookupProblems(rows), [
      "app_lookup_session_for_auth owned by app_migrator, who cannot see past row-level security",
    ]);
  });

  it("say which one is missing", () => {
    assert.deepEqual(lookupProblems(LOOKUPS.slice(0, -1).map(sound)), [`${LOOKUPS.at(-1)} missing`]);
  });
});

describe("the member role's policies, as the catalogue describes them", () => {
  const bound = (tablename: string): MemberPolicyRow => ({
    tablename,
    policyname: "member_isolation",
    permissive: "RESTRICTIVE",
    cmd: "ALL",
    roles: ["app_member"],
    qual: `("memberId" = app_current_member())`,
    with_check: `("memberId" = app_current_member())`,
  });

  it("have nothing wrong with them when each member table binds the role to one member", () => {
    assert.deepEqual(
      memberIsolationProblems(["Member", "Dependant", "TenantBranding"], [bound("Member"), bound("Dependant")]),
      [],
    );
  });

  it("name a table the role may read with no member policy, or a policy that does not hold", () => {
    assert.deepEqual(
      memberIsolationProblems(
        ["Member", "Dependant", "PremiumEvent", "Certificate", "Case"],
        [
          bound("Member"),
          { ...bound("Dependant"), permissive: "PERMISSIVE" },
          { ...bound("PremiumEvent"), roles: ["public"] },
          { ...bound("Certificate"), qual: "true", with_check: null },
        ],
      ),
      [
        "Dependant (PERMISSIVE)",
        "PremiumEvent -> public",
        "Certificate reads no member",
        "Certificate writes without a member",
        "Case",
      ],
    );
  });

  it("name a policy limited to one command, or one that only asks that some member is named", () => {
    assert.deepEqual(
      memberIsolationProblems(
        ["Dependant", "PremiumEvent", "AuditLog"],
        [
          { ...bound("Dependant"), cmd: "UPDATE" },
          { ...bound("PremiumEvent"), qual: "(app_current_member() IS NOT NULL)", with_check: null },
          {
            ...bound("AuditLog"),
            qual: `("actorMemberId" = app_current_member())`,
            with_check: `(("actorMemberId" = app_current_member()) AND ("actorId" IS NULL) AND ("actorEmail" IS NULL))`,
          },
        ],
      ),
      ["Dependant (only UPDATE)", "PremiumEvent reads no member", "PremiumEvent writes without a member"],
    );
  });

  it("refuse a member condition widened with OR", () => {
    assert.deepEqual(
      memberIsolationProblems(
        ["Dependant"],
        [{ ...bound("Dependant"), qual: `(("memberId" = app_current_member()) OR true)`, with_check: null }],
      ),
      ["Dependant reads no member", "Dependant writes without a member"],
    );
  });
});
