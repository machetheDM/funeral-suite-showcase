import { Pool, type QueryResult } from "pg";
import { loadEnvOnce } from "@/lib/env";

/**
 * A row as it comes back from a catalogue or fixture query. Values are
 * `unknown` rather than `any` so that a test asserting on a column has to say
 * what it expects — `assert.deepEqual` takes unknown perfectly happily.
 */
export type Row = Record<string, unknown>;

/** Issue a query on whichever connection the surrounding helper opened. */
export type Query = (sql: string, params?: unknown[]) => Promise<QueryResult<Row>>;

/**
 * Fixtures for the tenant-isolation tests.
 *
 * Two parlours, each with a member and a case. Obviously fictional names, and
 * ids that are recognisable on sight in a failing assertion — if a test prints
 * a row belonging to 2222…, that is Parlour B's data in Parlour A's hands and
 * the digits say so without anyone having to look anything up.
 *
 * Fixture setup connects as app_migrator, not as the application. That is not
 * a shortcut around the policies: app_user genuinely cannot create a parlour
 * (migration 0002 grants it SELECT on Tenant and nothing more), so provisioning
 * is an operator action here exactly as it will be in production. The
 * assertions all run as app_user, through the same code paths the application
 * uses.
 */

export const TENANT_A = {
  id: "11111111-1111-4111-8111-111111111111",
  slug: "test-parlour-a",
  name: "Test Parlour A",
} as const;

export const TENANT_B = {
  id: "22222222-2222-4222-8222-222222222222",
  slug: "test-parlour-b",
  name: "Test Parlour B",
} as const;

export const MEMBER_A = "1111aaaa-1111-4111-8111-111111111111";
export const MEMBER_B = "2222bbbb-2222-4222-8222-222222222222";
export const CASE_A = "1111cccc-1111-4111-8111-111111111111";
export const CASE_B = "2222dddd-2222-4222-8222-222222222222";

export const USER_A = {
  id: "1111eeee-1111-4111-8111-111111111111",
  email: "owner@test-parlour-a.invalid",
  name: "Lerato Mashego",
} as const;

export const USER_B = {
  id: "2222ffff-2222-4222-8222-222222222222",
  email: "owner@test-parlour-b.invalid",
  name: "Kagiso Radebe",
} as const;

let admin: Pool | undefined;

/** A connection as app_migrator. Fixtures only — never an assertion. */
export function adminPool(): Pool {
  loadEnvOnce();
  admin ??= new Pool({ connectionString: process.env.MIGRATE_DATABASE_URL });
  return admin;
}

/** A connection as app_user: what the application gets, policies and all. */
export function appPool(): Pool {
  loadEnvOnce();
  return new Pool({ connectionString: process.env.DATABASE_URL });
}

/**
 * Runs `fn` as app_migrator, inside a transaction, with the tenant context
 * open — because the restrictive policies in migration 0002 carry no TO clause
 * and therefore bind the operator role too.
 *
 * That is not an inconvenience to route around; it is the invariant. There is
 * no role in this database that can see two parlours at once, so provisioning
 * one means naming the one you are provisioning. If this function ever grows
 * an "admin bypass", the boundary is gone and the tests here will not notice.
 */
async function asOperator<T>(
  tenantId: string,
  fn: (q: Query) => Promise<T>,
): Promise<T> {
  const client = await adminPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn((sql, params) => client.query(sql, params));
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function seedTwoTenants(): Promise<void> {
  await clearFixtures();

  const fixtures = [
    {
      tenant: TENANT_A,
      user: USER_A,
      member: { id: MEMBER_A, no: "A-0001", name: "Thandi Mokoena" },
      kase: { id: CASE_A, ref: "A-C-001", deceased: "Nomsa Mokoena" },
    },
    {
      tenant: TENANT_B,
      user: USER_B,
      member: { id: MEMBER_B, no: "B-0001", name: "Sipho Ndlovu" },
      kase: { id: CASE_B, ref: "B-C-001", deceased: "Jabulani Ndlovu" },
    },
  ];

  for (const f of fixtures) {
    await asOperator(f.tenant.id, async (q) => {
      await q(
        `INSERT INTO "Tenant" ("id", "name", "slug", "kind") VALUES ($1, $2, $3, 'LIVE')`,
        [f.tenant.id, f.tenant.name, f.tenant.slug],
      );
      await q(
        `INSERT INTO "User" ("id", "tenantId", "email", "name", "role")
         VALUES ($1, $2, $3, $4, 'OWNER')`,
        [f.user.id, f.tenant.id, f.user.email, f.user.name],
      );
      await q(
        `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName")
         VALUES ($1, $2, $3, $4)`,
        [f.member.id, f.tenant.id, f.member.no, f.member.name],
      );
      await q(
        `INSERT INTO "Case" ("id", "tenantId", "reference", "deceasedName")
         VALUES ($1, $2, $3, $4)`,
        [f.kase.id, f.tenant.id, f.kase.ref, f.kase.deceased],
      );
    });
  }
}

export async function clearFixtures(): Promise<void> {
  for (const t of [TENANT_A, TENANT_B]) {
    await asOperator(t.id, async (q) => {
      // The foreign keys are ON DELETE RESTRICT on purpose — removing a parlour
      // must never silently take its families' records with it — so children go
      // first and the parlour itself last.
      await q(`DELETE FROM "AuditLog" WHERE "tenantId" = $1`, [t.id]);
      await q(`DELETE FROM "Session" WHERE "tenantId" = $1`, [t.id]);
      await q(`DELETE FROM "Member" WHERE "tenantId" = $1`, [t.id]);
      await q(`DELETE FROM "Case" WHERE "tenantId" = $1`, [t.id]);
      await q(`DELETE FROM "User" WHERE "tenantId" = $1`, [t.id]);
      await q(`DELETE FROM "Tenant" WHERE "id" = $1`, [t.id]);
    });
  }
}

export async function closeAdminPool(): Promise<void> {
  await admin?.end();
  admin = undefined;
}

/**
 * Sets a password hash on a fixture user. Existing isolation tests keep
 * `passwordHash` null; login tests opt in. Goes through asOperator so the
 * tenant context is open — there is still no role that can see two parlours.
 */
export async function setUserPasswordHash(
  tenantId: string,
  userId: string,
  passwordHash: string,
): Promise<void> {
  await asOperator(tenantId, async (q) => {
    await q(`UPDATE "User" SET "passwordHash" = $1 WHERE "id" = $2`, [passwordHash, userId]);
  });
}

/**
 * Marks a fixture user disabled (or clears it). Login must refuse a disabled
 * account with the same generic error as a wrong password — a distinct
 * "account disabled" message is how you enumerate who still works here.
 */
export async function setUserDisabledAt(
  tenantId: string,
  userId: string,
  disabledAt: Date | null,
): Promise<void> {
  await asOperator(tenantId, async (q) => {
    await q(`UPDATE "User" SET "disabledAt" = $1 WHERE "id" = $2`, [disabledAt, userId]);
  });
}

/**
 * Flips Tenant.kind inside that parlour's context. Used to prove the demo
 * seed will not write once the row is no longer DEMO — without this, the
 * refusal is a comment rather than a test.
 */
export async function setTenantKind(
  tenantId: string,
  kind: "LIVE" | "DEMO",
): Promise<void> {
  await asOperator(tenantId, async (q) => {
    await q(`UPDATE "Tenant" SET kind = $1::"TenantKind" WHERE id = $2`, [kind, tenantId]);
  });
}

/**
 * Runs `fn` on one app_user connection inside a transaction, with the tenant
 * context set the way `withTenant` sets it in the application.
 *
 * The tests use raw pg rather than the Prisma helper for one reason: several
 * of them need to assert what happens with *no* tenant context, or with a
 * deliberately wrong one, and the whole point of `withTenant` is that it will
 * not let you do that.
 */
export async function asTenant<T>(
  pool: Pool,
  tenantId: string | null,
  fn: (q: Query) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (tenantId !== null) {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    }
    const result = await fn((sql, params) => client.query(sql, params));
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
