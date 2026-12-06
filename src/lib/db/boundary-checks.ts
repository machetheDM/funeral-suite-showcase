import type { QueryResult } from "pg";

/**
 * The structural checks on the tenant boundary, as data.
 *
 * WHY THESE LIVE HERE AND NOT INSIDE THE TEST FILE
 *
 * Two things consume them:
 *
 *   rls-structure.test.ts    asserts every check finds nothing
 *   scripts/verify-boundary  breaks the boundary on purpose and asserts the
 *                            matching check finds it
 *
 * If the script reimplemented the checks, it would prove that *something
 * similar* catches a break. Sharing one implementation is what makes
 * "the test suite catches this" literally true rather than nearly true, and
 * stops the two drifting the first time a check is tightened.
 *
 * Each check returns the offending items. Empty means the boundary holds.
 */

export type Row = Record<string, unknown>;

/** Issue a query on whichever connection the caller opened. */
export type Query = (sql: string, params?: unknown[]) => Promise<QueryResult<Row>>;

export type BoundaryCheck = {
  /** Stable handle, used by the verify script to name the check it expects. */
  id: string;
  /** Reads as a sentence in test output. */
  name: string;
  /** What it means, in plain words, if this ever finds something. */
  consequence: string;
  offenders(q: Query): Promise<string[]>;
};

/**
 * Prisma's own migration bookkeeping. It carries no tenantId and app_user
 * holds no privilege on it — which rls-structure.test.ts asserts separately,
 * so this exemption cannot quietly widen into a hole.
 */
export const EXEMPT = new Set(["_prisma_migrations"]);

/**
 * Tables that belong to no parlour, each held to an exact shape instead of
 * a tenant policy. One so far: the sign-in count by address, which has to
 * count an attempt before anybody is looked up (migration 20261117120000
 * says why). Every column it may have and every grant app_user may hold on
 * it are listed; the "outside-tenants" check below reports anything else,
 * so a tenantId, a name or an UPDATE added here later fails the build
 * rather than quietly opening a table to every parlour.
 */
export const OUTSIDE_TENANTS: Readonly<Record<string, { columns: readonly string[]; appUser: readonly string[] }>> = {
  SignInAttempt: { columns: ["addressKey", "at", "door", "id"], appUser: ["DELETE", "INSERT", "SELECT"] },
};

/** Keyed on its own id rather than a tenantId column. */
export const KEYED_ON_ID = new Set(["Tenant"]);

type TableRow = {
  name: string;
  owner: string;
  rls_enabled: boolean;
  rls_forced: boolean;
};

export async function businessTables(q: Query): Promise<TableRow[]> {
  const { rows } = await q(`
    SELECT c.relname                   AS name,
           pg_get_userbyid(c.relowner) AS owner,
           c.relrowsecurity            AS rls_enabled,
           c.relforcerowsecurity       AS rls_forced
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY c.relname
  `);
  return (rows as unknown as TableRow[]).filter((t) => !EXEMPT.has(t.name) && !(t.name in OUTSIDE_TENANTS));
}

type PolicyRow = {
  tablename: string;
  policyname: string;
  permissive: string;
  /** ALL, or the one command the policy is limited to. */
  cmd: string;
  roles: string[];
  qual: string | null;
  with_check: string | null;
};

async function policies(q: Query): Promise<PolicyRow[]> {
  // roles is name[], which node-postgres hands back as the raw literal
  // "{public}". Casting to text[] gets a parsed array.
  const { rows } = await q(`
    SELECT tablename, policyname, permissive, cmd, roles::text[] AS roles, qual, with_check
    FROM pg_policies WHERE schemaname = 'public'
  `);
  return rows as unknown as PolicyRow[];
}

const tenantPolicies = async (q: Query) =>
  (await policies(q)).filter((p) => p.policyname === "tenant_isolation");

/**
 * The relations a grant can open: tables, partitioned tables, views,
 * materialised views and foreign tables. Not only tables: a view reads its
 * tables as its owner, so one granted to a role escapes whatever policies
 * bind that role.
 */
const GRANTABLE = `c.relkind IN ('r', 'p', 'v', 'm', 'f')`;

/** The functions allowed to read a row before any parlour is known. */
export const LOOKUPS = [
  "app_lookup_user_for_login",
  "app_lookup_session_for_auth",
  "app_lookup_certificate_for_verify",
  "app_lookup_tribute_page",
  "app_lookup_parlour_site",
  "app_lookup_parlour_site_page",
  "app_lookup_parlour_logo",
  "app_lookup_member_access_code",
  "app_lookup_member_device",
  "app_lookup_member_session",
  "app_lookup_trials_past_end",
] as const;

/**
 * The tables those lookups read. Where the lookups' owner is not a
 * superuser it is granted SELECT on these and on nothing else, by the
 * migration that installs each lookup (20261003090000 for the first four,
 * 20261007120000 for the member app's three, 20261007140000 for the
 * parlour's website, 20261105150000 for its logo, 20261111120000 for the
 * trials past their end date). hosted-setup.test.ts
 * holds this list and those migrations to each other.
 */
export const LOOKUP_TABLES: readonly string[] = [
  "Certificate",
  "MemberAccessCode",
  "MemberDevice",
  "MemberSession",
  "ParlourSite",
  "ParlourSitePage",
  "Plan",
  "Session",
  "Tenant",
  "TenantBranding",
  "TenantLogo",
  "TributePage",
  "User",
];

/**
 * Everything app_member, the role a member's own pages run as, may hold.
 * Exactly this: a privilege missing from the database only makes a member
 * page fail, which a test sees, but one more than this is reported by
 * no-other-grantees.
 *
 * Nothing here may write a member's book, and nothing here holds a code, a
 * PIN hash or a token: sign-in runs as app_user, as staff sign-in does.
 *
 * The inbox is MemberInboxItem, a copy of each message placed for the
 * member, and the role reads that and not its three neighbours. The message
 * record (MemberMessage) holds stand-ins' phone numbers: a demonstration
 * SMS about a member is addressed to a worker in the room. A notification
 * permission (MemberPushSubscription) holds the push service's address for
 * the phone, which is enough to wake it. And the attempts
 * (MemberPushAttempt) say nothing a member needs. Whether this phone allows
 * notifications is read for the member as app_user, in
 * src/lib/auth/member-push.ts, and recorded as the member.
 */
export const MEMBER_GRANTS: Readonly<Record<string, readonly string[]>> = {
  AuditLog: ["INSERT", "SELECT"],
  Certificate: ["SELECT"],
  Dependant: ["SELECT"],
  Member: ["SELECT"],
  MemberInboxItem: ["SELECT"],
  MemberRequest: ["SELECT"],
  MemberStatement: ["SELECT"],
  ParlourHelpPage: ["SELECT"],
  ParlourSitePage: ["SELECT"],
  PremiumChange: ["SELECT"],
  PremiumEvent: ["SELECT"],
  Plan: ["SELECT"],
  TenantBranding: ["SELECT"],
};

/**
 * Of those, the ones that are about the parlour and not about a person.
 * tenant_isolation alone scopes them. Every other table app_member holds
 * anything on must also bind it to one member. A plan is the parlour's own
 * offer, the same for every member (migration 20261008150000). The
 * parlour's help pages and its website's words are the parlour's own
 * information, written by the owner and already public on its website
 * (migration 20261117120000).
 */
export const MEMBER_TENANT_WIDE = new Set(["ParlourHelpPage", "ParlourSitePage", "Plan", "TenantBranding"]);

/**
 * The columns app_member may read of a table it holds no table-wide grant
 * on, and only SELECT. One table: a member sees their own claims' status
 * and dates on their phone (migration 20261008150000), and nothing else of
 * a claim. Not the basis, which is a person's reasoning about a family
 * written for the parlour and its underwriter; not who decided, a staff
 * member's name; not slaDueAt, the parlour's own clock; not caseId, the
 * funeral file. Sorted, as the catalogue lists them.
 *
 * A column grant is still a grant: member-isolation holds Claim to one
 * member as it holds every table the role reads, and member-claim-columns
 * says, column by column, that this is all the role can read of it.
 */
export const MEMBER_COLUMN_GRANTS: Readonly<Record<string, readonly string[]>> = {
  Claim: ["decidedAt", "id", "memberId", "openedAt", "status", "tenantId"],
};

export type LookupRow = {
  name: string;
  security_definer: boolean;
  config: string[] | null;
  owner: string;
  owner_sees_past_rls: boolean;
  app_user_exec: boolean;
  public_exec: boolean;
  /** Every other role that may run it, by name. Superusers and the owner are left out. */
  others_exec: string[];
};

/** What is wrong with the lookups as the catalogue describes them. Empty means nothing. */
export function lookupProblems(rows: LookupRow[]): string[] {
  const found = new Map(rows.map((row) => [row.name, row]));
  const bad: string[] = [];
  for (const name of LOOKUPS) {
    const row = found.get(name);
    if (!row) {
      bad.push(`${name} missing`);
      continue;
    }
    if (!row.security_definer) bad.push(`${name} SECURITY INVOKER`);
    const config = Array.isArray(row.config) ? row.config : [];
    if (!config.some((c) => c.replace(/\s/g, "") === "search_path=public")) {
      bad.push(`${name} search_path not pinned to public`);
    }
    if (!row.owner_sees_past_rls) {
      // FORCE RLS means an app_migrator-owned definer sees nothing
      // without a tenant GUC. Login happens before one exists.
      //
      // Superuser or BYPASSRLS, not superuser alone: a hosted Postgres
      // does not hand out a superuser. What the lookup needs is an owner
      // row-level security does not apply to, and either attribute is
      // that. Asking for superuser only would fail a database that works.
      bad.push(`${name} owned by ${row.owner}, who cannot see past row-level security`);
    }
    if (!row.app_user_exec) bad.push(`${name} not executable by app_user`);
    if (row.public_exec) bad.push(`${name} executable by PUBLIC`);
    // PUBLIC is one way in. A grant to a named role is another, and a
    // hosted database makes such grants by default to the roles behind its
    // web API. "Only app_user" has to mean it.
    for (const other of row.others_exec) bad.push(`${name} executable by ${other}`);
  }
  return bad;
}

export type GrantRow = { table_name: string; grantee: string; privileges: string[] };

/**
 * What the demo-reset role holds on every table a parlour has rows in, and
 * on Tenant: all four, because a reset deletes the demo parlour and writes it
 * again (migration 20261105090000). The audit trail is the one exception. The demo-reset-only-demo check is what
 * holds each of those tables to a DEMO parlour.
 */
export const DEMO_RESET_ROLE = "app_demo_reset";
export const DEMO_RESET_PRIVILEGES: readonly string[] = ["DELETE", "INSERT", "SELECT", "UPDATE"];
/** The audit trail is never changed by any role, so the reset may read, append and erase it, and not UPDATE. */
const DEMO_RESET_TABLE_PRIVILEGES: Readonly<Record<string, readonly string[]>> = {
  AuditLog: ["DELETE", "INSERT", "SELECT"],
};

/**
 * Grants on a parlour's tables to anybody but the application's role.
 *
 * One exception, and it is narrow: the lookups' owner may hold SELECT on the
 * tables the lookups read. Without it a host with no superuser refuses every
 * sign-in. It already sees past row-level security, so the grant gives it
 * nothing it could not otherwise be given; any more than SELECT, or any
 * other table, is reported.
 */
export function grantProblems(rows: GrantRow[], lookupOwner: string | null): string[] {
  return rows
    .filter((row) => !EXEMPT.has(row.table_name))
    .filter((row) => row.grantee !== "app_user")
    // The member role, on exactly the tables and privileges it was given.
    // An exact match, not a subset: "SELECT on Member" is allowed, and
    // "SELECT, UPDATE on Member" is reported whole. The member-isolation
    // check is what holds each of these tables to one member.
    .filter(
      (row) =>
        !(
          row.grantee === "app_member" &&
          (MEMBER_GRANTS[row.table_name] ?? []).join(",") === [...row.privileges].sort().join(",")
        ),
    )
    // Its column grants, reported as Table.column: SELECT alone, on exactly
    // the columns it was given. SELECT on Claim.basis is reported, and so is
    // UPDATE on Claim.status.
    .filter((row) => {
      if (row.grantee !== "app_member") return true;
      const [table, column, ...rest] = row.table_name.split(".");
      return !(
        column !== undefined &&
        rest.length === 0 &&
        (MEMBER_COLUMN_GRANTS[table] ?? []).includes(column) &&
        row.privileges.length === 1 &&
        row.privileges[0] === "SELECT"
      );
    })
    // The demo-reset role, on whole tables only and exactly these four. A
    // column grant to it, or TRUNCATE, which no policy binds, is reported.
    .filter(
      (row) =>
        !(
          row.grantee === DEMO_RESET_ROLE &&
          !row.table_name.includes(".") &&
          [...row.privileges].sort().join(",") ===
            (DEMO_RESET_TABLE_PRIVILEGES[row.table_name] ?? DEMO_RESET_PRIVILEGES).join(",")
        ),
    )
    .filter(
      (row) =>
        !(
          row.grantee === lookupOwner &&
          LOOKUP_TABLES.includes(row.table_name) &&
          row.privileges.length === 1 &&
          row.privileges[0] === "SELECT"
        ),
    )
    .map((row) => `${row.table_name} -> ${row.grantee} (${row.privileges.join(", ")})`);
}

/**
 * The member role's own policies, as data, for the member-isolation check.
 *
 * Every table app_member may touch, other than the parlour-wide ones, needs
 * a RESTRICTIVE member_isolation policy that is written TO app_member, for
 * every command, and compares one column with app_current_member() for both
 * reading and writing. RESTRICTIVE so a permissive policy added later cannot
 * widen it; TO app_member so it never narrows a staff query; for every
 * command because a policy FOR UPDATE does not bind a SELECT at all, and
 * the member would read the whole parlour; one equality so it is neither
 * USING (true) nor "app_current_member() IS NOT NULL", which names the
 * function and binds nobody.
 *
 * A view the role holds is reported too, as a table with no policy: a view
 * reads its tables as its owner, so the member's policies never apply to it.
 */
export type MemberPolicyRow = PolicyRow;

/** `("memberId" = app_current_member())`, as pg_policies prints it. */
const MEMBER_EQUALITY = String.raw`\((?:"[A-Za-z]+"|[a-z_]+) = app_current_member\(\)\)`;

/**
 * That equality alone, or AND-ed with flat further conditions, which can
 * only narrow it: the audit trail's write condition also asks that a
 * member's row names no staff actor. Anything else is refused, an OR or a
 * NOT around the equality among it, rather than reasoned about.
 */
const MEMBER_CONDITION = new RegExp(
  String.raw`^(?:${MEMBER_EQUALITY}|\(${MEMBER_EQUALITY}(?: AND \([^()]*\))+\))$`,
);

export function memberIsolationProblems(
  memberTables: readonly string[],
  rows: readonly MemberPolicyRow[],
): string[] {
  const bad: string[] = [];
  for (const table of memberTables) {
    if (MEMBER_TENANT_WIDE.has(table)) continue;
    const policy = rows.find((p) => p.tablename === table && p.policyname === "member_isolation");
    if (!policy) {
      bad.push(table);
      continue;
    }
    if (policy.permissive !== "RESTRICTIVE") bad.push(`${table} (${policy.permissive})`);
    if (policy.cmd !== "ALL") bad.push(`${table} (only ${policy.cmd})`);
    if (policy.roles.length !== 1 || policy.roles[0] !== "app_member") {
      bad.push(`${table} -> ${policy.roles.join(",")}`);
    }
    if (!MEMBER_CONDITION.test(policy.qual ?? "")) bad.push(`${table} reads no member`);
    if (!MEMBER_CONDITION.test(policy.with_check ?? policy.qual ?? "")) {
      bad.push(`${table} writes without a member`);
    }
  }
  return bad;
}

/**
 * The demo-reset role's own policies, as data, for the demo-reset-only-demo
 * check.
 *
 * Every table the role holds anything on needs a RESTRICTIVE
 * demo_reset_only_demo policy, written TO app_demo_reset, for every command,
 * whose reading and writing condition is exactly "the parlour in context is
 * DEMO": app_current_tenant_is_demo(), or on Tenant itself kind = 'DEMO'.
 * RESTRICTIVE so no permissive policy added later widens it past the demo;
 * TO the role so it never narrows a staff query; exact, so a condition that
 * merely mentions the function (OR true) is refused rather than reasoned
 * about. tenant_isolation is checked for every role by the checks above.
 */
const DEMO_CONDITION = /^app_current_tenant_is_demo\(\)$/;
const DEMO_TENANT_CONDITION = /^\(kind = 'DEMO'::"TenantKind"\)$/;

export function demoResetProblems(resetTables: readonly string[], rows: readonly PolicyRow[]): string[] {
  const bad: string[] = [];
  for (const table of resetTables) {
    const policy = rows.find((p) => p.tablename === table && p.policyname === "demo_reset_only_demo");
    if (!policy) {
      bad.push(table);
      continue;
    }
    const condition = table === "Tenant" ? DEMO_TENANT_CONDITION : DEMO_CONDITION;
    if (policy.permissive !== "RESTRICTIVE") bad.push(`${table} (${policy.permissive})`);
    if (policy.cmd !== "ALL") bad.push(`${table} (only ${policy.cmd})`);
    if (policy.roles.length !== 1 || policy.roles[0] !== DEMO_RESET_ROLE) {
      bad.push(`${table} -> ${policy.roles.join(",")}`);
    }
    if (!condition.test(policy.qual ?? "")) bad.push(`${table} reads past the demo`);
    if (!condition.test(policy.with_check ?? policy.qual ?? "")) bad.push(`${table} writes past the demo`);
  }
  return bad;
}

/**
 * The triggers that keep a member's messages and notifications to their
 * rules (migrations 20261002120000, 20261008090100). Each refuses something
 * no grant or policy can: a message or a notification in a parlour whose
 * member app is closed, for a held family, from wording nobody approved, or
 * through a permission that ended. Switched off, every one of those writes
 * goes through, and nothing else in this file would notice: a disabled
 * trigger changes no grant and no policy.
 */
export const MEMBER_APP_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "MemberMessage", trigger: "MemberMessage_demonstration_goes_to_stand_in" },
  { table: "MemberMessage", trigger: "MemberMessage_words_are_frozen" },
  { table: "MemberInboxItem", trigger: "MemberInboxItem_only_what_was_written" },
  { table: "MemberPushSubscription", trigger: "MemberPushSubscription_guard" },
  { table: "MemberPushAttempt", trigger: "MemberPushAttempt_guard" },
  { table: "MemberDevice", trigger: "MemberDevice_ends_its_notifications" },
  { table: "MessageSettings", trigger: "MessageSettings_demo_never_live" },
  // The cap on demonstration stand-ins (20261002120000). Added last, after
  // it was found unwatched: switched off, a parlour could add any number of
  // phones that every demonstration message goes to. Last, because the
  // unit test in rls-structure.test.ts switches off index 2.
  { table: "MessageStandIn", trigger: "MessageStandIn_at_most_five" },
];

/**
 * What the application's role is refused on those tables, although
 * app_secure_tenant_table granted it everything. What a member was told is
 * removed by the operator, who says so in the incident record, and an inbox
 * item is never changed by anybody.
 *
 * no-other-grantees passes over app_user by design, so a DELETE handed back
 * to it would be invisible to every other check here.
 */
export const APP_USER_MAY_NOT: readonly { table: string; privilege: "UPDATE" | "DELETE" }[] = [
  { table: "MemberMessage", privilege: "DELETE" },
  { table: "MemberInboxItem", privilege: "UPDATE" },
  { table: "MemberInboxItem", privilege: "DELETE" },
  { table: "MemberPushSubscription", privilege: "DELETE" },
  { table: "MemberPushAttempt", privilege: "DELETE" },
];

/**
 * The triggers that keep a plan's terms and the record of calls to members
 * to their rules (migration 20261008150000). A plan's benefits are frozen
 * once saved and it is retired once; a member is put only on a plan still
 * offered; a call is logged only to a number the member agreed to be
 * phoned on, never for a family held for a person; and "asked not to be
 * called" ends that permission in the same transaction, and a wrong
 * number every permission given on the number (migration 20261101120000). Switched off, a benefit disappears from under the families
 * on a plan, or a family who just lost somebody is recorded as phoned
 * about premiums, and no grant or policy here would notice.
 */
export const PLAN_AND_CALL_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "Plan", trigger: "Plan_terms_are_frozen" },
  { table: "Member", trigger: "Member_plan_still_offered" },
  { table: "MemberCall", trigger: "MemberCall_guard" },
  { table: "MemberCall", trigger: "MemberCall_ends_permission_to_phone" },
];

/**
 * What the application's role is refused on those tables. A plan is never
 * deleted: a member on it, retired or not, still names it, and removing it
 * takes their benefits off the record. A call is appended and never changed
 * or removed: "who phoned this family, and when" has the same answer next
 * month.
 */
export const PLAN_AND_CALL_APP_USER_MAY_NOT: readonly { table: string; privilege: "UPDATE" | "DELETE" }[] = [
  { table: "Plan", privilege: "DELETE" },
  { table: "MemberCall", privilege: "UPDATE" },
  { table: "MemberCall", privilege: "DELETE" },
];

/**
 * The triggers that keep a trial parlour to its rules (migration
 * 20261010120100). A trial stays a trial, and no parlour becomes one; its
 * letterhead says trial; the made-up office sign-in stays made up and
 * cannot sign in; a scenario belongs to a trial only, staff add at most two
 * to each, and none after the end date; every account holder in a trial
 * belongs to a scenario, checked at COMMIT, and keeps the id that check
 * knows them by, so no tag can be moved onto them; every person in a trial is
 * named DEMO and given a number from the 082 000 block; and a trial
 * publishes no public page. Switched off, a trial could be turned live,
 * take a real book without limit, show a real name or number, or credit a
 * made-up sign-in that can sign in, and no grant or policy here would
 * notice.
 */
export const TRIAL_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "Tenant", trigger: "Tenant_trial_stays_a_trial" },
  { table: "TenantBranding", trigger: "TenantBranding_trial_says_so" },
  { table: "User", trigger: "User_example_stays_example" },
  { table: "TrialAccountHolder", trigger: "TrialAccountHolder_guard" },
  { table: "Member", trigger: "Member_in_a_trial_has_a_scenario" },
  { table: "Member", trigger: "Member_in_a_trial_keeps_its_id" },
  { table: "Member", trigger: "Member_trial_marked" },
  { table: "Dependant", trigger: "Dependant_trial_marked" },
  { table: "Deceased", trigger: "Deceased_trial_marked" },
  { table: "Informant", trigger: "Informant_trial_marked" },
  { table: "AnniversaryOptIn", trigger: "AnniversaryOptIn_trial_marked" },
  { table: "CaseReview", trigger: "CaseReview_trial_marked" },
  { table: "TributePage", trigger: "TributePage_not_in_a_trial" },
];

/**
 * What the application's role is refused on a trial's scenario tags. A tag
 * is written once: moving one frees a place under the cap and leaves the
 * guide describing a person as a case they are not, and removing one leaves
 * a member in a trial with no scenario. The operator's teardown removes
 * them with the parlour.
 */
export const TRIAL_APP_USER_MAY_NOT: readonly { table: string; privilege: "UPDATE" | "DELETE" }[] = [
  { table: "TrialAccountHolder", privilege: "UPDATE" },
  { table: "TrialAccountHolder", privilege: "DELETE" },
];

/**
 * The trigger that keeps a member's requests to the office to their rules
 * (migration 20261022090000): asked only from a phone signed in now, in a
 * parlour whose member app is open, one open of a kind and five a day,
 * never changed, and closed once in a person's name. Switched off, a phone
 * whose session ended could keep asking, a request could be rewritten into
 * something the member never asked, and nothing else here would notice. The
 * trial's mark on the people asked for is the trial's own guard.
 */
export const MEMBER_REQUEST_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "MemberRequest", trigger: "MemberRequest_guard" },
  { table: "MemberRequest", trigger: "MemberRequest_trial_marked" },
];

/**
 * A request is never removed by the application: what a family asked, and
 * who answered, has the same answer next month.
 */
export const MEMBER_REQUEST_APP_USER_MAY_NOT: readonly { table: string; privilege: "UPDATE" | "DELETE" }[] = [
  { table: "MemberRequest", privilege: "DELETE" },
];

/**
 * Stock on hand is derived from its movements (migration 20261022110000):
 * one trigger moves the count with each movement, another refuses the count
 * being written any other way.
 */
export const STOCK_LEDGER_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "StockMovement", trigger: "StockMovement_applies" },
  { table: "StockItem", trigger: "StockItem_count_guard" },
];

/** A movement is put right with another movement, never edited or removed. */
export const STOCK_LEDGER_APP_USER_MAY_NOT: readonly { table: string; privilege: "UPDATE" | "DELETE" }[] = [
  { table: "StockMovement", privilege: "UPDATE" },
  { table: "StockMovement", privilege: "DELETE" },
];

/**
 * Closing a case (migration 20261023110000): one guard stamps who and when
 * and keeps them, the others keep a closed case from taking new work.
 */
export const CASE_CLOSING_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "Case", trigger: "Case_close_guard" },
  { table: "CaseLine", trigger: "CaseLine_case_open" },
  { table: "ServiceEvent", trigger: "ServiceEvent_case_open" },
  { table: "CollectionJob", trigger: "CollectionJob_case_open" },
  { table: "MortuaryStay", trigger: "MortuaryStay_case_open" },
];

/**
 * A premium changes only by a dated change, which moves the member's
 * figure (migration 20261023130000), and a change is never rewritten.
 */
export const PREMIUM_CHANGE_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "PremiumChange", trigger: "PremiumChange_applies" },
  { table: "Member", trigger: "Member_premium_guard" },
];

export const PREMIUM_CHANGE_APP_USER_MAY_NOT: readonly { table: string; privilege: "UPDATE" | "DELETE" }[] = [
  { table: "PremiumChange", privilege: "UPDATE" },
  { table: "PremiumChange", privilege: "DELETE" },
];

/**
 * A claim's papers move only while it is open, and a payout follows an
 * approval and is never rewritten (migration 20261024090000).
 */
export const CLAIM_PAPER_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "ClaimPaper", trigger: "ClaimPaper_while_open" },
  { table: "ClaimPayout", trigger: "ClaimPayout_on_approved" },
];

export const CLAIM_PAPER_APP_USER_MAY_NOT: readonly { table: string; privilege: "UPDATE" | "DELETE" }[] = [
  { table: "ClaimPaper", privilege: "UPDATE" },
  { table: "ClaimPayout", privilege: "UPDATE" },
  { table: "ClaimPayout", privilege: "DELETE" },
];

/**
 * A tap from the tablet is stored once, bounded in time, refused on a
 * cancelled job, and never rewritten (migration 20261024120000).
 */
export const COLLECTION_EVENT_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "CollectionEvent", trigger: "CollectionEvent_arrives" },
];

export const COLLECTION_EVENT_APP_USER_MAY_NOT: readonly { table: string; privilege: "UPDATE" | "DELETE" }[] = [
  { table: "CollectionEvent", privilege: "UPDATE" },
  { table: "CollectionEvent", privilege: "DELETE" },
];

/**
 * The cold room register (migration 20261024150000): a stay that has ended
 * is not changed, a release names who made it, and the application cannot
 * delete a stay.
 */
export const COLD_ROOM_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "MortuaryStay", trigger: "MortuaryStay_guard" },
];

export const COLD_ROOM_APP_USER_MAY_NOT: readonly { table: string; privilege: "UPDATE" | "DELETE" }[] = [
  { table: "MortuaryStay", privilege: "DELETE" },
];

/**
 * Money collected at a door and the receipts that go to members' phones
 * (migration 20261117120000): a recorded premium takes one change only, the
 * hand-in that counted it; a hand-in adds up and is never rewritten; a
 * receipt goes only to the number a member gave, with their agreement, in a
 * live parlour whose owner switched receipts on.
 */
export const FIELD_CASH_AND_RECEIPT_GUARDS: readonly { table: string; trigger: string }[] = [
  { table: "PremiumEvent", trigger: "PremiumEvent_guard" },
  { table: "CashHandIn", trigger: "CashHandIn_guard" },
  { table: "CashHandIn", trigger: "CashHandIn_adds_up" },
  { table: "MessageSettings", trigger: "MessageSettings_sms_receipts_switch" },
  { table: "MemberMessage", trigger: "MemberMessage_receipt_sms_guard" },
];

export const FIELD_CASH_APP_USER_MAY_NOT: readonly { table: string; privilege: "UPDATE" | "DELETE" }[] = [
  { table: "CashHandIn", privilege: "UPDATE" },
  { table: "CashHandIn", privilege: "DELETE" },
];

export type GuardRow = { trigger_name: string; enabled: string };

/**
 * Pure, for the unit test: a guard that is missing, or one not firing for
 * ordinary sessions. pg_trigger.tgenabled is 'O' (origin and local, the
 * default) or 'A' (always) for a trigger that fires; 'D' is disabled, and
 * 'R' fires only for replication, which no session of ours is.
 */
export function guardProblems(
  rows: readonly GuardRow[],
  guards: readonly { trigger: string }[] = MEMBER_APP_GUARDS,
): string[] {
  const found = new Map(rows.map((row) => [row.trigger_name, row.enabled]));
  const bad: string[] = [];
  for (const { trigger } of guards) {
    const enabled = found.get(trigger);
    if (enabled === undefined) bad.push(`${trigger} missing`);
    else if (enabled !== "O" && enabled !== "A") bad.push(`${trigger} switched off`);
  }
  return bad;
}

/**
 * Guards that are missing or switched off, and privileges app_user holds
 * that it was refused, for one set of each. Asked of the role, not of the
 * table's own list: here the question is what app_user can do, however it
 * came to hold it.
 *
 * UPDATE is asked column by column (has_any_column_privilege), because
 * has_table_privilege sees only a grant on the whole table: a grant of
 * UPDATE on a call's outcome alone rewrites the call, and the table-wide
 * question answers no. DELETE has no column form.
 */
async function guardOffenders(
  q: Query,
  guards: readonly { trigger: string }[],
  mayNot: readonly { table: string; privilege: string }[],
): Promise<string[]> {
  const triggers = await q(
    `
    SELECT t.tgname AS trigger_name, t.tgenabled::text AS enabled
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgname = ANY($1)
  `,
    [guards.map((g) => g.trigger)],
  );
  const grants = await q(
    `
    SELECT x.table_name, x.privilege
    FROM unnest($1::text[], $2::text[]) AS x(table_name, privilege)
    JOIN pg_class c ON c.relname = x.table_name
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE CASE WHEN x.privilege IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
               THEN has_any_column_privilege('app_user', c.oid, x.privilege)
               ELSE has_table_privilege('app_user', c.oid, x.privilege)
          END
    ORDER BY 1, 2
  `,
    [mayNot.map((p) => p.table), mayNot.map((p) => p.privilege)],
  );
  return [
    ...guardProblems(triggers.rows as unknown as GuardRow[], guards),
    ...grants.rows.map((r) => `${r.table_name}: app_user may ${r.privilege}`),
  ];
}

export type ColumnPrivilegeRow = { column_name: string; privileges: string[] };

/**
 * Pure, for the unit test: what app_member can do to Claim beyond reading
 * the six columns it was given, and any of those six it cannot read.
 * `tableWide` is what it holds on the table itself, which reaches every
 * column at once, the basis among them.
 */
export function claimColumnProblems(rows: readonly ColumnPrivilegeRow[], tableWide: readonly string[]): string[] {
  const allowed = MEMBER_COLUMN_GRANTS.Claim;
  const bad = tableWide.map((privilege) => `Claim: app_member may ${privilege} the whole table`);
  for (const row of rows) {
    for (const privilege of row.privileges) {
      if (privilege !== "SELECT" || !allowed.includes(row.column_name)) {
        bad.push(`Claim.${row.column_name}: app_member may ${privilege}`);
      }
    }
  }
  for (const column of allowed) {
    const row = rows.find((r) => r.column_name === column);
    if (!row?.privileges.includes("SELECT")) bad.push(`Claim.${column}: app_member may not SELECT`);
  }
  return bad;
}

export const boundaryChecks: BoundaryCheck[] = [
  {
    id: "outside-tenants",
    name: "holds each table outside every parlour to its exact columns and grants",
    consequence:
      "a table no tenant policy covers would be read and written by every parlour at once, so anything beyond its listed columns and grants is a leak",
    async offenders(q) {
      const bad: string[] = [];
      for (const [table, shape] of Object.entries(OUTSIDE_TENANTS)) {
        const columns = await q(
          `SELECT a.attname::text AS name
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname = $1 AND a.attnum > 0 AND NOT a.attisdropped
           ORDER BY 1`,
          [table],
        );
        const have = columns.rows.map((r) => r.name as string);
        if (have.length === 0) continue;
        for (const column of have) if (!shape.columns.includes(column)) bad.push(`${table}.${column}: not a column this table may have`);
        const grants = await q(
          `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END AS grantee,
                  array_agg(DISTINCT a.privilege_type::text ORDER BY a.privilege_type::text) AS privileges
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN LATERAL aclexplode(c.relacl) AS a
           WHERE n.nspname = 'public' AND c.relname = $1 AND a.grantee <> c.relowner
           GROUP BY 1`,
          [table],
        );
        for (const row of grants.rows) {
          const privileges = (row.privileges as string[]).join(",");
          if (row.grantee === "app_user" && privileges === shape.appUser.join(",")) continue;
          bad.push(`${table}: ${row.grantee} holds ${privileges}`);
        }
        const columnGrants = await q(
          `SELECT att.attname::text AS name
           FROM pg_attribute att
           JOIN pg_class c ON c.oid = att.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname = $1 AND att.attacl IS NOT NULL`,
          [table],
        );
        for (const row of columnGrants.rows) bad.push(`${table}.${row.name as string}: a column grant`);
        const owner = await q(
          `SELECT pg_get_userbyid(c.relowner)::text AS owner FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = $1`,
          [table],
        );
        if (owner.rows[0]?.owner !== "app_migrator") bad.push(`${table} owned by ${owner.rows[0]?.owner as string}`);
      }
      return bad;
    },
  },

  {
    id: "rls-enabled",
    name: "has row-level security enabled",
    consequence: "one parlour can read another's rows",
    async offenders(q) {
      return (await businessTables(q)).filter((t) => !t.rls_enabled).map((t) => t.name);
    },
  },

  {
    id: "rls-forced",
    name: "has row-level security forced, so the owner is not exempt either",
    consequence:
      "the role that owns the tables skips every policy — and migrations run as that role",
    async offenders(q) {
      return (await businessTables(q)).filter((t) => !t.rls_forced).map((t) => t.name);
    },
  },

  {
    id: "owned-by-migrator",
    name: "is owned by app_migrator, never by the application's role",
    consequence: "a table owned by app_user would be exempt from its own policies",
    async offenders(q) {
      return (await businessTables(q))
        .filter((t) => t.owner !== "app_migrator")
        .map((t) => `${t.name} owned by ${t.owner}`);
    },
  },

  {
    id: "has-tenant-column",
    name: "carries a tenantId column to filter on",
    consequence: "there is nothing for a policy to key off",
    async offenders(q) {
      // pg_attribute, not information_schema.columns: the latter only shows
      // tables the current role holds some privilege on, so a table created
      // without a grant would be reported as missing the column rather than as
      // ungranted — a true failure with a misleading message.
      const { rows } = await q(`
        SELECT c.relname AS table_name
        FROM pg_attribute a
        JOIN pg_class c     ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND a.attname = 'tenantId'
          AND a.attnum > 0
          AND NOT a.attisdropped
      `);
      const have = new Set(rows.map((r) => r.table_name as string));
      return (await businessTables(q))
        .filter((t) => !KEYED_ON_ID.has(t.name) && !have.has(t.name))
        .map((t) => t.name);
    },
  },

  {
    id: "policy-exists",
    name: "has a tenant_isolation policy for every command",
    consequence: "the table is readable across parlours",
    async offenders(q) {
      // For every command, not merely present: a tenant_isolation written
      // FOR UPDATE does not bind a SELECT, and the table reads across
      // parlours with a policy of the right name on it.
      const all = await tenantPolicies(q);
      return (await businessTables(q))
        .filter((t) => !all.some((p) => p.tablename === t.name && p.cmd === "ALL"))
        .map((t) => t.name);
    },
  },

  {
    id: "policy-restrictive",
    name: "has a RESTRICTIVE tenant policy, so no policy added later can widen it",
    consequence:
      "a future permissive policy would be OR-ed with the boundary and escape it",
    async offenders(q) {
      return (await tenantPolicies(q))
        .filter((p) => p.permissive !== "RESTRICTIVE")
        .map((p) => `${p.tablename} (${p.permissive})`);
    },
  },

  {
    id: "policy-binds-all-roles",
    name: "binds every role, including the one that owns the tables",
    consequence:
      "a policy scoped TO app_user exempts app_migrator and makes FORCE decorative",
    async offenders(q) {
      // pg_policies reports an unrestricted policy as applying to {public}.
      return (await tenantPolicies(q))
        .filter((p) => p.roles.length !== 1 || p.roles[0] !== "public")
        .map((p) => `${p.tablename} -> ${p.roles.join(",")}`);
    },
  },

  {
    id: "policy-consults-context",
    name: "actually consults the tenant context",
    consequence: "a policy that says USING (true) protects nothing",
    async offenders(q) {
      return (await tenantPolicies(q))
        .filter((p) => !(p.qual ?? "").includes("app_current_tenant"))
        .map((p) => p.tablename);
    },
  },

  {
    id: "policy-checks-writes",
    name: "checks writes as well as reads",
    consequence:
      "USING filters what you can see; if the write condition is not the tenant condition, a row can be written under another parlour's id",
    async offenders(q) {
      return (await tenantPolicies(q))
        .filter((p) => {
          // Postgres falls back to USING when WITH CHECK is omitted — "the
          // USING expression will be used both to determine which rows are
          // visible and which new rows will be allowed to be added". So the
          // effective write condition is with_check ?? qual, and a policy
          // carrying only USING is still safe.
          //
          // Checking with_check alone would flag that safe policy and say a
          // row could be written under another parlour's id, which would be
          // false. A check whose stated consequence is untrue is the same
          // class of problem as the information_schema trap above.
          const effectiveWriteCondition = p.with_check ?? p.qual ?? "";
          return !effectiveWriteCondition.includes("app_current_tenant");
        })
        .map((p) => p.tablename);
    },
  },

  {
    id: "auth-lookups",
    name: "the pre-context lookups are SECURITY DEFINER, pinned search_path, owned by a role that sees past row-level security, and executable only by app_user",
    consequence:
      "login cannot find a user under FORCE RLS — or anyone in the database can run the one function allowed to see past it",
    async offenders(q) {
      const { rows } = await q(`
        SELECT p.proname AS name,
               p.prosecdef AS security_definer,
               p.proconfig AS config,
               pg_get_userbyid(p.proowner) AS owner,
               (r.rolsuper OR r.rolbypassrls) AS owner_sees_past_rls,
               has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_user_exec,
               has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
               ARRAY(
                 SELECT o.rolname::text
                 FROM pg_roles o
                 WHERE NOT o.rolsuper
                   AND o.oid <> p.proowner
                   AND o.rolname <> 'app_user'
                   AND has_function_privilege(o.oid, p.oid, 'EXECUTE')
                 ORDER BY o.rolname
               ) AS others_exec
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = ANY($1)
      `, [[...LOOKUPS]]);

      return lookupProblems(rows as unknown as LookupRow[]);
    },
  },

  {
    id: "no-other-grantees",
    name: "is granted to nobody but the application's role",
    consequence:
      "the tenant setting is not a secret: any role that can read a table can name a parlour and read its rows, and on a hosted database some roles answer to the public internet",
    async offenders(q) {
      // The explicit grants on each table, not has_table_privilege: that
      // also answers yes for a superuser and for membership, and would
      // bury the one line that matters.
      //
      // Column grants too. They are kept on the column, not the table, so a
      // check that read only the table's list would pass GRANT UPDATE
      // ("passwordHash") ON "User" TO anybody. A column grant is reported
      // as Table.column and matches no exception below, whoever holds it
      // but app_user.
      const { rows } = await q(`
        SELECT c.relname AS table_name,
               CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END AS grantee,
               array_agg(DISTINCT a.privilege_type::text ORDER BY a.privilege_type::text) AS privileges
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(c.relacl) AS a
        WHERE n.nspname = 'public' AND ${GRANTABLE} AND a.grantee <> c.relowner
        GROUP BY 1, 2
        UNION ALL
        SELECT c.relname || '.' || att.attname AS table_name,
               CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END AS grantee,
               array_agg(DISTINCT a.privilege_type::text ORDER BY a.privilege_type::text) AS privileges
        FROM pg_attribute att
        JOIN pg_class c ON c.oid = att.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(att.attacl) AS a
        WHERE n.nspname = 'public' AND ${GRANTABLE}
          AND att.attnum > 0 AND NOT att.attisdropped
          AND a.grantee <> c.relowner
        GROUP BY 1, 2
        ORDER BY 1, 2
      `);
      const installer = await q(`
        SELECT pg_get_userbyid(p.proowner)::text AS owner
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'app_install_auth_lookup'
      `);
      const lookupOwner = (installer.rows[0]?.owner as string | undefined) ?? null;
      return grantProblems(rows as unknown as GrantRow[], lookupOwner);
    },
  },

  {
    id: "member-isolation",
    name: "binds the member role to one member on every table it may read",
    consequence:
      "a member signed in on their own phone could read another member's cover in the same parlour",
    async offenders(q) {
      // The tables the role actually holds something on, from the catalogue,
      // not from MEMBER_GRANTS: a grant somebody added without a policy is
      // exactly what this has to find.
      //
      // A column grant counts: SELECT on six of Claim's columns reads six
      // columns of every claim in the parlour unless a policy says whose.
      const { rows } = await q(`
        SELECT c.relname AS table_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(c.relacl) AS a
        WHERE n.nspname = 'public' AND ${GRANTABLE}
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'app_member')
        UNION
        SELECT c.relname AS table_name
        FROM pg_attribute att
        JOIN pg_class c ON c.oid = att.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(att.attacl) AS a
        WHERE n.nspname = 'public' AND ${GRANTABLE}
          AND att.attnum > 0 AND NOT att.attisdropped
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'app_member')
        ORDER BY 1
      `);
      const tables = rows.map((r) => r.table_name as string);
      return memberIsolationProblems(tables, await policies(q));
    },
  },

  {
    id: "demo-reset-only-demo",
    name: "holds the demo-reset role to a DEMO parlour on every table it may touch",
    consequence:
      "the demo owner's reset button runs as that role, and could empty or rewrite a real parlour's book",
    async offenders(q) {
      // From the catalogue, as member-isolation does: a grant somebody
      // added without the policy is what this has to find.
      const { rows } = await q(
        `
        SELECT c.relname AS table_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(c.relacl) AS a
        WHERE n.nspname = 'public' AND ${GRANTABLE}
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
        UNION
        SELECT c.relname AS table_name
        FROM pg_attribute att
        JOIN pg_class c ON c.oid = att.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(att.attacl) AS a
        WHERE n.nspname = 'public' AND ${GRANTABLE}
          AND att.attnum > 0 AND NOT att.attisdropped
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
        ORDER BY 1
      `,
        [DEMO_RESET_ROLE],
      );
      return demoResetProblems(
        rows.map((r) => r.table_name as string),
        await policies(q),
      );
    },
  },

  {
    id: "member-app-guards",
    name: "that keeps a member's messages and notifications has its guards switched on, and the application cannot delete what a member was told",
    consequence:
      "a switched-off guard lets a member's phone be woken in a parlour that is closed, for a held family, or with words nobody approved; a granted DELETE or UPDATE lets the record of what a member was told be changed or disappear",
    async offenders(q) {
      return guardOffenders(q, MEMBER_APP_GUARDS, APP_USER_MAY_NOT);
    },
  },

  {
    id: "plan-and-call-guards",
    name: "that keeps a plan's terms or the calls made to members has its guards switched on, and the application cannot delete a plan or rewrite a call",
    consequence:
      "a switched-off guard lets a plan's benefits change under the families on it, puts a member on a plan the parlour no longer offers, or records a family who just lost somebody as phoned about premiums; a granted DELETE or UPDATE lets a plan, or the record of who phoned a family, be changed or disappear",
    async offenders(q) {
      return guardOffenders(q, PLAN_AND_CALL_GUARDS, PLAN_AND_CALL_APP_USER_MAY_NOT);
    },
  },

  {
    id: "member-request-guards",
    name: "that keeps a member's requests to the office has its guards switched on, and the application cannot delete one",
    consequence:
      "a switched-off guard lets a phone whose session ended keep asking, or a request be rewritten into something the member never asked; a granted DELETE lets the record of what a family asked disappear",
    async offenders(q) {
      return guardOffenders(q, MEMBER_REQUEST_GUARDS, MEMBER_REQUEST_APP_USER_MAY_NOT);
    },
  },

  {
    id: "stock-ledger-guards",
    name: "that counts stock moves the count only with a movement, and the application cannot rewrite or remove a movement",
    consequence:
      "a count on hand could be typed over, or a movement edited away, and nobody could say which funeral took the last tent; or two funerals could both be given it",
    async offenders(q) {
      return guardOffenders(q, STOCK_LEDGER_GUARDS, STOCK_LEDGER_APP_USER_MAY_NOT);
    },
  },

  {
    id: "case-closing-guards",
    name: "that holds a funeral case records who closed it and when, and a closed case takes no new work",
    consequence:
      "a case could be closed by nobody, at a time the caller chose, or have a service or a coffin added after the family was told it was finished",
    async offenders(q) {
      return guardOffenders(q, CASE_CLOSING_GUARDS, []);
    },
  },

  {
    id: "premium-change-guards",
    name: "that holds what members pay changes a premium only from a month, in a person's name, and never rewrites a change",
    consequence:
      "a premium could be typed over and every past month re-rated, so a member who paid in full reads as lapsed; or a change could be edited until nobody can say what a month owed",
    async offenders(q) {
      return guardOffenders(q, PREMIUM_CHANGE_GUARDS, PREMIUM_CHANGE_APP_USER_MAY_NOT);
    },
  },

  {
    id: "field-cash-and-receipt-guards",
    name: "that holds cash collected at a door and members' SMS receipts keeps a premium as recorded, a hand-in as counted, and a receipt to the member's own number",
    consequence:
      "a premium could be edited after the member was handed a receipt for it, cash could be counted in by the person who collected it or made to add up to anything, or a receipt could go to a number the member never gave",
    async offenders(q) {
      return guardOffenders(q, FIELD_CASH_AND_RECEIPT_GUARDS, FIELD_CASH_APP_USER_MAY_NOT);
    },
  },

  {
    id: "claim-paper-guards",
    name: "that holds a claim's papers and payout keeps the papers as decided on, and a payout as recorded",
    consequence:
      "a paper could be ticked after the decision so the file reads as if it was there; or a payout could be recorded on a claim nobody approved, or edited after the provider paid",
    async offenders(q) {
      return guardOffenders(q, CLAIM_PAPER_GUARDS, CLAIM_PAPER_APP_USER_MAY_NOT);
    },
  },

  {
    id: "collection-event-guards",
    name: "that holds what happened on a collection keeps a tap as it was sent, inside its time, and off a cancelled job",
    consequence:
      "a tablet with a wrong clock could date a collection to next week, a cancelled collection could be marked done, or a tap could be edited after the family was told",
    async offenders(q) {
      return guardOffenders(q, COLLECTION_EVENT_GUARDS, COLLECTION_EVENT_APP_USER_MAY_NOT);
    },
  },

  {
    id: "cold-room-guards",
    name: "that holds the cold room register keeps a stay that has ended as it was, and names who released it",
    consequence:
      "a release tapped at the cold room door could be written over by a later one, a stay could be deleted from the register, or a body could leave with nobody named",
    async offenders(q) {
      return guardOffenders(q, COLD_ROOM_GUARDS, COLD_ROOM_APP_USER_MAY_NOT);
    },
  },

  {
    id: "trial-guards",
    name: "that holds a trial's rules keeps them switched on",
    consequence:
      "a trial could be turned live, take a real book without limit, show a real name or number, or credit a made-up sign-in that can sign in",
    async offenders(q) {
      return guardOffenders(q, TRIAL_GUARDS, TRIAL_APP_USER_MAY_NOT);
    },
  },

  {
    id: "member-claim-columns",
    name: "that holds a claim shows a member's pages its status and dates, and nothing else of it",
    consequence:
      "a member's phone could read what a person at the parlour wrote about their family's claim, who decided it, the parlour's own deadline, or the funeral file; or, with one of the six missing, the member's claims cannot be shown at all",
    async offenders(q) {
      // The role by oid, through to_regrole: a database without app_member
      // answers NULL here, so every column is reported unreadable, rather
      // than the whole check failing on "role does not exist".
      const columns = await q(`
        SELECT a.attname::text AS column_name,
               ARRAY(
                 SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS p
                 WHERE has_column_privilege(to_regrole('app_member'), c.oid, a.attnum, p)
               ) AS privileges
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'Claim'
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum
      `);
      const table = await q(`
        SELECT p AS privilege
        FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p
        WHERE has_table_privilege(to_regrole('app_member'), to_regclass('public."Claim"'), p)
      `);
      return claimColumnProblems(
        columns.rows as unknown as ColumnPrivilegeRow[],
        table.rows.map((r) => r.privilege as string),
      );
    },
  },
];

export function checkById(id: string): BoundaryCheck {
  const found = boundaryChecks.find((c) => c.id === id);
  if (!found) throw new Error(`No boundary check with id ${JSON.stringify(id)}`);
  return found;
}
