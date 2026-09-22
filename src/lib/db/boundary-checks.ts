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
  return (rows as unknown as TableRow[]).filter((t) => !EXEMPT.has(t.name));
}

type PolicyRow = {
  tablename: string;
  policyname: string;
  permissive: string;
  roles: string[];
  qual: string | null;
  with_check: string | null;
};

async function policies(q: Query): Promise<PolicyRow[]> {
  // roles is name[], which node-postgres hands back as the raw literal
  // "{public}". Casting to text[] gets a parsed array.
  const { rows } = await q(`
    SELECT tablename, policyname, permissive, roles::text[] AS roles, qual, with_check
    FROM pg_policies WHERE schemaname = 'public'
  `);
  return rows as unknown as PolicyRow[];
}

const tenantPolicies = async (q: Query) =>
  (await policies(q)).filter((p) => p.policyname === "tenant_isolation");

export const boundaryChecks: BoundaryCheck[] = [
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
    name: "has a tenant_isolation policy",
    consequence: "the table is readable across parlours",
    async offenders(q) {
      const all = await tenantPolicies(q);
      return (await businessTables(q))
        .filter((t) => !all.some((p) => p.tablename === t.name))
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
    name: "the pre-context lookups are SECURITY DEFINER, pinned search_path, superuser-owned, and executable only by app_user",
    consequence:
      "login cannot find a user under FORCE RLS — or anyone in the database can run the one function allowed to see past it",
    async offenders(q) {
      const expected = ["app_lookup_user_for_login", "app_lookup_session_for_auth"];
      const { rows } = await q(`
        SELECT p.proname AS name,
               p.prosecdef AS security_definer,
               p.proconfig AS config,
               pg_get_userbyid(p.proowner) AS owner,
               r.rolsuper AS owner_is_super,
               has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_user_exec,
               has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = ANY($1)
      `, [expected]);

      const found = new Map(rows.map((r) => [r.name as string, r]));
      const bad: string[] = [];
      for (const name of expected) {
        const row = found.get(name);
        if (!row) {
          bad.push(`${name} missing`);
          continue;
        }
        if (!row.security_definer) bad.push(`${name} SECURITY INVOKER`);
        const config = Array.isArray(row.config) ? (row.config as string[]) : [];
        if (!config.some((c) => c.replace(/\s/g, "") === "search_path=public")) {
          bad.push(`${name} search_path not pinned to public`);
        }
        if (!row.owner_is_super) {
          // FORCE RLS means an app_migrator-owned definer sees nothing
          // without a tenant GUC. Login happens before one exists.
          bad.push(`${name} owned by ${row.owner as string}, who is not a superuser`);
        }
        if (!row.app_user_exec) bad.push(`${name} not executable by app_user`);
        if (row.public_exec) bad.push(`${name} executable by PUBLIC`);
      }
      return bad;
    },
  },
];

export function checkById(id: string): BoundaryCheck {
  const found = boundaryChecks.find((c) => c.id === id);
  if (!found) throw new Error(`No boundary check with id ${JSON.stringify(id)}`);
  return found;
}
