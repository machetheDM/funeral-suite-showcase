import { boundaryChecks, businessTables, LOOKUPS, type Query } from "./boundary-checks";

/**
 * Whether a database is ready for the application, read from the database.
 *
 * WHY THIS EXISTS
 *
 * The local database is built by Docker from db/init and is known. A hosted
 * one is built by hand, on another day, by somebody following a list: the
 * roles, the installer, the migrations. For months the handover notes said
 * of the hosted database, "what is in it is not known". A list of steps
 * cannot answer that. A question put to the database can.
 *
 * Everything here is a read, and it runs as app_user: the same role the
 * application gets, with the same privileges. So it also answers the
 * question that matters most the first time a parlour signs in, which is
 * whether that role can do what the application needs and nothing more.
 *
 * Two halves. `readFacts` asks the database. `judge` turns the answers into
 * sentences, and is pure so the sentences can be tested without breaking a
 * database to see them.
 */

export type RoleFact = { name: string; superuser: boolean; bypassesRls: boolean };

export type InstallerFact = {
  owner: string;
  ownerSeesPastRls: boolean;
  securityDefiner: boolean;
  publicCanRun: boolean;
  /** Null when app_migrator does not exist, so there is nobody to ask about. */
  migratorCanRun: boolean | null;
  /** Every other role that may run it. Superusers and the owner are left out. */
  othersCanRun: string[];
};

/**
 * app_member, the role a member's own pages run as. Null when it does not
 * exist. app_user takes it for one transaction; it must never be able to
 * sign in on its own, see past row-level security, or be inherited.
 */
export type MemberRoleFact = {
  canLogin: boolean;
  superuser: boolean;
  bypassesRls: boolean;
  /** Null when app_user is not a member of it at all. */
  appUserInherits: boolean | null;
  appUserCanSwitch: boolean | null;
  canCreateTables: boolean;
  /** Pre-context lookups it may run. There must be none. */
  runsLookups: string[];
};

export type BoundaryFact = { id: string; name: string; consequence: string; offenders: string[] };

/** A lookup called with a value nobody has. `refused` is the database's own words. */
export type ProbeFact = { name: string; refused: string | null };

export type DatabaseFacts = {
  connectedAs: string;
  database: string;
  /** app_user and app_migrator, when they exist. */
  roles: RoleFact[];
  memberRole: MemberRoleFact | null;
  /**
   * app_demo_reset, the role the demo owner's reset button runs as, held by
   * the same rules as app_member: no sign-in, switched into, never
   * inherited. Null when it does not exist.
   */
  demoResetRole: MemberRoleFact | null;
  /** Whether the connected role could create a table, which it would then own. */
  canCreateTables: boolean;
  /** Tables in the public schema, without Prisma's own bookkeeping. */
  tables: string[];
  /** What the connected role holds on Prisma's migration table. Empty when that table is absent. */
  onMigrationTable: string[];
  installer: InstallerFact | null;
  boundary: BoundaryFact[];
  probes: ProbeFact[];
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function switchedRoleFact(row: Record<string, unknown> | undefined): MemberRoleFact | null {
  if (!row) return null;
  return {
    canLogin: row.can_login as boolean,
    superuser: row.superuser as boolean,
    bypassesRls: row.bypasses_rls as boolean,
    appUserInherits: (row.app_user_inherits as boolean | null) ?? null,
    appUserCanSwitch: (row.app_user_can_switch as boolean | null) ?? null,
    canCreateTables: row.can_create as boolean,
    runsLookups: (row.runs_lookups as string[]) ?? [],
  };
}

/** What is wrong with a role app_user switches into, in words. Empty when nothing is. */
function switchedRoleProblems(name: string, fact: MemberRoleFact | null): string[] {
  if (!fact) return [`${name} does not exist`];
  const problems: string[] = [];
  if (fact.canLogin) problems.push("it can sign in");
  if (fact.superuser) problems.push("it is a superuser");
  if (fact.bypassesRls) problems.push("it has BYPASSRLS");
  if (fact.appUserCanSwitch !== true) problems.push("app_user cannot switch into it");
  if (fact.appUserInherits !== false) problems.push("app_user inherits it");
  if (fact.canCreateTables) problems.push("it may create tables");
  for (const lookup of fact.runsLookups) problems.push(`it may run ${lookup}`);
  return problems;
}

export async function readFacts(q: Query): Promise<DatabaseFacts> {
  const who = await q(`SELECT current_user::text AS connected_as, current_database()::text AS database`);

  const roles = await q(`
    SELECT rolname::text AS name, rolsuper AS superuser, rolbypassrls AS bypasses_rls
    FROM pg_roles WHERE rolname IN ('app_user', 'app_migrator') ORDER BY rolname
  `);
  const roleFacts: RoleFact[] = roles.rows.map((row) => ({
    name: row.name as string,
    superuser: row.superuser as boolean,
    bypassesRls: row.bypasses_rls as boolean,
  }));
  const migratorExists = roleFacts.some((role) => role.name === "app_migrator");

  const create = await q(`SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS can`);

  // inherit_option and set_option are per grant, from Postgres 16.
  const switchedInto = async (role: string) => (await q(
    `
    SELECT r.rolcanlogin AS can_login,
           r.rolsuper AS superuser,
           r.rolbypassrls AS bypasses_rls,
           -- Over every grant, not one of them: from Postgres 16 there is
           -- one per grantor, and a grant that inherits must not hide
           -- behind one that does not.
           (SELECT bool_or(m.inherit_option) FROM pg_auth_members m
             WHERE m.roleid = r.oid AND m.member = (SELECT oid FROM pg_roles WHERE rolname = 'app_user'))
             AS app_user_inherits,
           (SELECT bool_and(m.set_option) FROM pg_auth_members m
             WHERE m.roleid = r.oid AND m.member = (SELECT oid FROM pg_roles WHERE rolname = 'app_user'))
             AS app_user_can_switch,
           has_schema_privilege(r.oid, 'public', 'CREATE') AS can_create,
           ARRAY(
             SELECT p.proname::text
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public'
               AND p.proname = ANY($1)
               AND has_function_privilege(r.oid, p.oid, 'EXECUTE')
             ORDER BY 1
           ) AS runs_lookups
    FROM pg_roles r
    WHERE r.rolname = $2
  `,
    [[...LOOKUPS], role],
  )).rows[0];
  const memberRow = await switchedInto("app_member");
  const demoResetRow = await switchedInto("app_demo_reset");


  // The oid form answers NULL for a table that is not there. The name form
  // raises, and a database with no migrations has no such table.
  const migrationTable = await q(`
    SELECT p.priv
    FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p(priv)
    WHERE has_table_privilege(current_user, to_regclass('public._prisma_migrations')::oid, p.priv)
    ORDER BY p.priv
  `);

  const installer = await q(
    `
    SELECT pg_get_userbyid(p.proowner)::text AS owner,
           (r.rolsuper OR r.rolbypassrls) AS owner_sees_past_rls,
           p.prosecdef AS security_definer,
           has_function_privilege('public', p.oid, 'EXECUTE') AS public_can_run,
           CASE WHEN $1::boolean THEN has_function_privilege('app_migrator', p.oid, 'EXECUTE') END AS migrator_can_run,
           ARRAY(
             SELECT o.rolname::text
             FROM pg_roles o
             WHERE NOT o.rolsuper
               AND o.oid <> p.proowner
               AND o.rolname <> 'app_migrator'
               AND has_function_privilege(o.oid, p.oid, 'EXECUTE')
             ORDER BY o.rolname
           ) AS others_can_run
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE n.nspname = 'public' AND p.proname = 'app_install_auth_lookup'
  `,
    [migratorExists],
  );
  const found = installer.rows[0];

  const boundary: BoundaryFact[] = [];
  for (const check of boundaryChecks) {
    let offenders: string[];
    try {
      offenders = await check.offenders(q);
    } catch (error) {
      // A check that could not run has not passed. Say so in its place.
      offenders = [`could not be checked: ${message(error)}`];
    }
    boundary.push({ id: check.id, name: check.name, consequence: check.consequence, offenders });
  }

  // Called for a value nobody has. A lookup that works answers with no
  // row. One whose owner cannot read its table answers "permission denied",
  // and it would answer that to every person who tried to sign in.
  const probes: ProbeFact[] = [];
  for (const name of LOOKUPS) {
    try {
      await q(`SELECT count(*) FROM ${name}($1)`, ["database-check-a-value-nobody-has"]);
      probes.push({ name, refused: null });
    } catch (error) {
      probes.push({ name, refused: message(error) });
    }
  }

  return {
    connectedAs: who.rows[0].connected_as as string,
    database: who.rows[0].database as string,
    roles: roleFacts,
    memberRole: switchedRoleFact(memberRow),
    demoResetRole: switchedRoleFact(demoResetRow),
    canCreateTables: create.rows[0].can as boolean,
    tables: (await businessTables(q)).map((table) => table.name),
    onMigrationTable: migrationTable.rows.map((row) => row.priv as string),
    installer: found
      ? {
          owner: found.owner as string,
          ownerSeesPastRls: found.owner_sees_past_rls as boolean,
          securityDefiner: found.security_definer as boolean,
          publicCanRun: found.public_can_run as boolean,
          migratorCanRun: (found.migrator_can_run as boolean | null) ?? null,
          othersCanRun: (found.others_can_run as string[]) ?? [],
        }
      : null,
    boundary,
    probes,
  };
}

export type Finding = {
  ok: boolean;
  /** Reads as a sentence, and says what is wanted. */
  what: string;
  /** What was found instead. */
  found?: string;
  /** What that would mean for a parlour, in plain words. */
  means?: string;
};

export type Verdict = {
  ready: boolean;
  findings: Finding[];
  /** The one thing to do next, or null when there is nothing left to do. */
  next: string | null;
};

const SETUP = "Run db/hosted/01-roles.sql as the database's admin role (docs/DEPLOY.md, step 2).";
const MIGRATE = "Run the migrations as app_migrator (docs/DEPLOY.md, step 3).";

export function judge(facts: DatabaseFacts, expectedTables: readonly string[]): Verdict {
  const findings: Finding[] = [];
  const add = (ok: boolean, what: string, found?: string, means?: string) =>
    findings.push(ok ? { ok, what } : { ok, what, found, means });

  const role = (name: string) => facts.roles.find((candidate) => candidate.name === name);
  const describe = (name: string): string => {
    const fact = role(name);
    if (!fact) return `${name} does not exist`;
    if (fact.superuser) return `${name} is a superuser`;
    if (fact.bypassesRls) return `${name} has BYPASSRLS`;
    return `${name} is as it should be`;
  };
  const plain = (name: string): boolean => {
    const fact = role(name);
    return fact !== undefined && !fact.superuser && !fact.bypassesRls;
  };

  // --- who is asking ---------------------------------------------------
  const asAppUser = facts.connectedAs === "app_user";
  add(
    asAppUser,
    "This connection is app_user, the role the application uses",
    `connected as ${facts.connectedAs}`,
    "every answer below is about the wrong role, and the application must never connect as this one",
  );

  // --- the two roles ---------------------------------------------------
  const appUserPlain = plain("app_user");
  add(
    appUserPlain,
    "app_user exists and cannot switch row-level security off",
    describe("app_user"),
    "the role serving requests could read every parlour at once",
  );
  const migratorPlain = plain("app_migrator");
  add(
    migratorPlain,
    "app_migrator exists, to own the tables, and cannot switch row-level security off either",
    describe("app_migrator"),
    "there is nobody to run the migrations, or the role that runs them is exempt from the boundary",
  );

  // --- the member role -------------------------------------------------
  const memberProblems = switchedRoleProblems("app_member", facts.memberRole);
  const memberRoleOk = memberProblems.length === 0;
  add(
    memberRoleOk,
    "app_member exists for a member's own pages: it cannot sign in, app_user can switch into it, and app_user does not inherit it",
    memberProblems.join("; "),
    "a member's pages cannot run, or the policies that hold a member to their own cover also empty every staff page",
  );

  // --- the demo-reset role ---------------------------------------------
  const demoResetProblems = switchedRoleProblems("app_demo_reset", facts.demoResetRole);
  const demoResetRoleOk = demoResetProblems.length === 0;
  add(
    demoResetRoleOk,
    "app_demo_reset exists for the demo owner's reset button: it cannot sign in, app_user can switch into it, and app_user does not inherit it",
    demoResetProblems.join("; "),
    "the demo cannot be reset from its settings, or the policies that hold the reset to the demo also empty every real parlour's pages",
  );
  add(
    !facts.canCreateTables,
    "The connected role cannot create a table of its own",
    `${facts.connectedAs} may create tables in the public schema`,
    "a table it created would carry no policy at all",
  );

  // --- the installer ---------------------------------------------------
  const installer = facts.installer;
  const installerProblems: string[] = [];
  if (!installer) {
    installerProblems.push("app_install_auth_lookup does not exist");
  } else {
    if (!installer.securityDefiner) installerProblems.push("it is not SECURITY DEFINER");
    if (!installer.ownerSeesPastRls) {
      installerProblems.push(`its owner, ${installer.owner}, cannot see past row-level security`);
    }
    if (installer.publicCanRun) installerProblems.push("PUBLIC may run it");
    if (installer.migratorCanRun === false) installerProblems.push("app_migrator may not run it");
    for (const other of installer.othersCanRun) installerProblems.push(`${other} may run it`);
  }
  const installerOk = installerProblems.length === 0;
  add(
    installerOk,
    "The lookup installer is in place, owned by a role that sees past row-level security, and open to app_migrator only",
    installerProblems.join("; "),
    "the migrations cannot install sign-in, or somebody else can rewrite what sign-in does",
  );

  // --- the tables ------------------------------------------------------
  const present = new Set(facts.tables);
  const missing = expectedTables.filter((table) => !present.has(table));
  const expected = new Set(expectedTables);
  const strangers = facts.tables.filter((table) => !expected.has(table));
  const tablesOk = missing.length === 0;
  add(
    tablesOk,
    `Every table the application reads is here (${expectedTables.length - missing.length} of ${expectedTables.length})`,
    missing.length === expectedTables.length
      ? "none of them exist"
      : `missing: ${missing.join(", ")}`,
    "the migrations have not been run against this database, or not all of them",
  );
  add(
    strangers.length === 0,
    "No table is here that the application does not know",
    strangers.join(", "),
    "somebody else made it, and it carries none of our policies",
  );

  // --- the boundary ----------------------------------------------------
  // With no tables every "every table ..." check is true of nothing, and a
  // row of ticks would say the boundary holds on a database that has none.
  const anyOfOurs = facts.tables.some((table) => expected.has(table));
  let boundaryOk = true;
  if (!anyOfOurs) {
    boundaryOk = false;
    add(
      false,
      "The tenant boundary holds on every table",
      "there are no tables to check it on yet",
      "nothing can be said about the boundary until the migrations have run",
    );
  } else {
    for (const check of facts.boundary) {
      const ok = check.offenders.length === 0;
      if (!ok) boundaryOk = false;
      const sentence = check.id === "auth-lookups" ? check.name : `every table ${check.name}`;
      add(ok, sentence.charAt(0).toUpperCase() + sentence.slice(1), check.offenders.join("; "), check.consequence);
    }
  }

  // --- the lookups, asked for real --------------------------------------
  const refused = facts.probes.filter((probe) => probe.refused !== null);
  const probesOk = refused.length === 0 && facts.probes.length > 0;
  add(
    probesOk,
    "Each lookup answers when asked for somebody who does not exist",
    facts.probes.length === 0
      ? "none of them could be asked"
      : refused.map((probe) => `${probe.name}: ${probe.refused}`).join("; "),
    "nobody in any parlour can sign in, check a certificate, or open a family page",
  );

  // --- Prisma's own table ----------------------------------------------
  add(
    facts.onMigrationTable.length === 0,
    "The connected role holds nothing on Prisma's migration table",
    `it holds ${facts.onMigrationTable.join(", ")}`,
    "the application's role could rewrite the record of which migrations ran",
  );

  const ready = findings.every((finding) => finding.ok);

  let next: string | null = null;
  if (!asAppUser) {
    next = "Point DATABASE_URL at the app_user connection string and run this again.";
  } else if (!appUserPlain || !migratorPlain || !memberRoleOk || !demoResetRoleOk || facts.canCreateTables || !installerOk) {
    next = SETUP;
  } else if (!tablesOk) {
    next = MIGRATE;
  } else if (!ready) {
    next =
      boundaryOk && !probesOk
        ? "The lookups' owner cannot read a table a lookup reads. Migration 20261003090000 and each later migration that installs a lookup make that grant: check that every migration has run."
        : "Do not put a parlour's records in this database until every line above is a tick.";
  }

  return { ready, findings, next };
}

/** A connection string this check must not be run with. Null when it may. */
export function refusedConnection(url: string): string | null {
  const lower = url.toLowerCase();
  if (lower.includes("service_role") || lower.includes("service-role")) {
    return "That looks like a Supabase service_role credential. It ignores row-level security. This check runs as app_user.";
  }
  if (lower.includes("app_migrator")) {
    return "That is the app_migrator connection string. This check runs as app_user, the role the application uses.";
  }
  return null;
}

/** Where a connection string points, with the password left out. */
export function connectionTarget(url: string): string {
  try {
    const parsed = new URL(url);
    const database = parsed.pathname.replace(/^\//, "") || "(default database)";
    return `${decodeURIComponent(parsed.username)} at ${parsed.hostname}:${parsed.port || "5432"}, database ${database}`;
  } catch {
    return "(a connection string that could not be read)";
  }
}
