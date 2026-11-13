import { randomBytes, randomUUID } from "node:crypto";
import { Pool, type QueryResult } from "pg";
import { loadEnvOnce } from "@/lib/env";
import { MEMBER_DEVICE_TTL_MS, MEMBER_SESSION_TTL_MS } from "@/lib/auth/cookie";
import type { MemberPrincipal } from "./member";
import { deleteTenantRows } from "./tenant-rows";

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
/**
 * A second member in parlour A, for the member app's tests: two people in
 * one parlour is the case tenant isolation alone does not cover. Not seeded
 * by seedTwoTenants, whose parlour A has exactly one member; a test that
 * wants this one calls addFixtureMember.
 */
export const MEMBER_A2 = "1111aaa2-1111-4111-8111-111111111111";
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

/** Driver in parlour A — sees collections, not the book (ARCHITECTURE §6). */
export const DRIVER_A = {
  id: "1111dddd-1111-4111-8111-111111111111",
  email: "driver@test-parlour-a.invalid",
  name: "Tebogo Molefe",
} as const;

export const DECEASED_A = "1111dead-1111-4111-8111-111111111111";
export const DECEASED_B = "2222dead-2222-4222-8222-222222222222";

/**
 * A trial parlour (migration 20261010120100), beside the two live ones. Not
 * seeded by seedTwoTenants: a test that wants it calls seedTrialFixture.
 * Its name, slug and letterhead say trial, as the database requires, and
 * its one account holder is made up and tagged, as every holder in a trial
 * must be by the time the transaction that adds them ends.
 */
export const TENANT_T = {
  id: "33333333-3333-4333-8333-333333333333",
  slug: "trial-test-parlour",
  name: "Test Trial Parlour (TRIAL)",
} as const;

export const USER_T = {
  id: "3333eeee-3333-4333-8333-333333333333",
  email: "owner@trial-test-parlour.invalid",
  name: "Naledi Mahlangu",
} as const;

export const MEMBER_T = "3333aaaa-3333-4333-8333-333333333333";
export const MEMBER_T_NAME = "DEMO Test Holder";

/**
 * Two more parlour ids that src/lib/trial/operator.test.ts provisions as
 * trials through the real script. Listed here so clearFixtures removes
 * whatever a failed run of it left behind.
 */
export const TRIAL_TEST_IDS = [
  "44444444-4444-4444-8444-444444444444",
  "55555555-5555-4555-8555-555555555555",
] as const;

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
export async function asOperator<T>(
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
      driver: DRIVER_A,
      member: { id: MEMBER_A, no: "A-0001", name: "Thandi Mokoena" },
      kase: {
        id: CASE_A,
        ref: "A-C-001",
        deceasedId: DECEASED_A,
        deceased: "Nomsa Mokoena",
      },
    },
    {
      tenant: TENANT_B,
      user: USER_B,
      driver: null as typeof DRIVER_A | null,
      member: { id: MEMBER_B, no: "B-0001", name: "Sipho Ndlovu" },
      kase: {
        id: CASE_B,
        ref: "B-C-001",
        deceasedId: DECEASED_B,
        deceased: "Jabulani Ndlovu",
      },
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
      if (f.driver) {
        await q(
          `INSERT INTO "User" ("id", "tenantId", "email", "name", "role")
           VALUES ($1, $2, $3, $4, 'DRIVER')`,
          [f.driver.id, f.tenant.id, f.driver.email, f.driver.name],
        );
      }
      await q(
        `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName")
         VALUES ($1, $2, $3, $4)`,
        [f.member.id, f.tenant.id, f.member.no, f.member.name],
      );
      await q(
        `INSERT INTO "Case" ("id", "tenantId", "reference", "status")
         VALUES ($1, $2, $3, 'OPEN')`,
        [f.kase.id, f.tenant.id, f.kase.ref],
      );
      await q(
        `INSERT INTO "Deceased" ("id", "tenantId", "caseId", "fullName")
         VALUES ($1, $2, $3, $4)`,
        [f.kase.deceasedId, f.tenant.id, f.kase.id, f.kase.deceased],
      );
    });
  }
}

export async function clearFixtures(): Promise<void> {
  // Every fixture parlour, live and trial, through the one delete order the
  // seeder and the trial script use. A parlour that is absent deletes
  // nothing.
  for (const tenantId of [TENANT_A.id, TENANT_B.id, TENANT_T.id, ...TRIAL_TEST_IDS]) {
    await asOperator(tenantId, async (q) => {
      await deleteTenantRows(q, tenantId);
    });
  }
}

/**
 * The trial fixture, in one transaction as the operator: the parlour, its
 * letterhead, its owner, one made-up account holder seeded in PAID_UP, and
 * messages in demonstration mode. One transaction because the member is
 * refused at COMMIT unless their scenario tag was written with them. It
 * replaces whatever an earlier run left of it, and leaves parlours A and B
 * alone.
 */
export async function seedTrialFixture(): Promise<void> {
  await asOperator(TENANT_T.id, async (q) => {
    await deleteTenantRows(q, TENANT_T.id);
    await q(
      `INSERT INTO "Tenant" ("id", "name", "slug", "kind", "trialEndsOn")
       VALUES ($1, $2, $3, 'TRIAL', '2099-12-31')`,
      [TENANT_T.id, TENANT_T.name, TENANT_T.slug],
    );
    await q(
      `INSERT INTO "TenantBranding" ("id", "tenantId", "legalName", "address", "phone")
       VALUES (gen_random_uuid(), $1, $2, 'Set on the Letterhead page', 'Set on the Letterhead page')`,
      [TENANT_T.id, TENANT_T.name],
    );
    await q(
      `INSERT INTO "User" ("id", "tenantId", "email", "name", "role")
       VALUES ($1, $2, $3, $4, 'OWNER')`,
      [USER_T.id, TENANT_T.id, USER_T.email, USER_T.name],
    );
    await q(
      `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName", "monthlyPremiumCents")
       VALUES ($1, $2, 'DEMO-01A', $3, 15000)`,
      [MEMBER_T, TENANT_T.id, MEMBER_T_NAME],
    );
    await q(
      `INSERT INTO "TrialAccountHolder" ("id", "tenantId", "memberId", "scenario", "origin")
       VALUES (gen_random_uuid(), $1, $2, 'PAID_UP', 'SEEDED')`,
      [TENANT_T.id, MEMBER_T],
    );
    await q(
      `INSERT INTO "MessageSettings" ("id", "tenantId", "mode") VALUES (gen_random_uuid(), $1, 'DEMONSTRATION')`,
      [TENANT_T.id],
    );
  });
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
 *
 * LIVE and DEMO only. The database refuses any flip into or out of TRIAL
 * (Tenant_trial_stays_a_trial), so a wider type would only invite a call
 * that fails; trial-kind.test.ts makes those refused flips in raw SQL.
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

/** Adds one more member to a parlour seeded by seedTwoTenants. */
export async function addFixtureMember(
  tenantId: string,
  member: { id: string; no: string; name: string },
): Promise<void> {
  await asOperator(tenantId, async (q) => {
    await q(
      `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES ($1, $2, $3, $4)`,
      [member.id, tenantId, member.no, member.name],
    );
  });
}

/**
 * Puts an informant on a case seeded by seedTwoTenants, as a first call
 * would, linked to no member. Named and numbered as the caller says, so a
 * test can give the informant a member's own name and show that nothing is
 * matched by it.
 */
export async function addFixtureInformant(
  tenantId: string,
  caseId: string,
  informant: { name: string; phone?: string } = { name: "Lindiwe Mokoena" },
): Promise<string> {
  return asOperator(tenantId, async (q) => {
    const { rows } = await q(
      `INSERT INTO "Informant" ("id", "tenantId", "caseId", "fullName", "phone", "relationship", "contactConsent")
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'sibling', true) RETURNING "id"`,
      [tenantId, caseId, informant.name, informant.phone ?? "+27821110000"],
    );
    return rows[0].id as string;
  });
}

/**
 * Runs `fn` the way withMember runs a member's page: one app_user connection,
 * one transaction, SET LOCAL ROLE app_member, then the parlour and the
 * member. Either may be null, so a test can show what an unnamed member sees.
 *
 * Raw pg for the reason asTenant is: withMember will not let a test leave
 * the member out, and that is one of the things being tested.
 */
export async function asMember<T>(
  pool: Pool,
  tenantId: string | null,
  memberId: string | null,
  fn: (q: Query) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE app_member");
    if (tenantId !== null) {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    }
    if (memberId !== null) {
      await client.query("SELECT set_config('app.member_id', $1, true)", [memberId]);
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

// ---------------------------------------------------------------------------
// The member app's inbox and notifications (migration 20261008090100)
// ---------------------------------------------------------------------------
//
// All as the operator, inside the parlour's context, and all under the
// guards: app_migrator owns the tables, and the triggers bind it as they
// bind the application. A fixture placed here passes the same checks a
// receipt placed by the office does, so a test cannot pass on a row the
// application could never have written.
//
// Times are the database's own (app_now_utc()), or an ISO instant cast in
// SQL. node-postgres sends a Date in the process's own zone, and a column
// without a zone keeps the clock time and drops the zone: on a machine in
// South Africa that would be two hours out.

/**
 * Sets a parlour's message mode as the operator, adding its settings row if
 * it has none. DEMONSTRATION is half of what opens the member app; the
 * other half is the parlour being DEMO.
 */
export async function setMessageMode(tenantId: string, mode: "OFF" | "DEMONSTRATION"): Promise<void> {
  await asOperator(tenantId, async (q) => {
    await q(
      `INSERT INTO "MessageSettings" ("id", "tenantId", "mode") VALUES (gen_random_uuid(), $1, $2::"MessageMode")
       ON CONFLICT ("tenantId") DO UPDATE SET "mode" = EXCLUDED."mode"`,
      [tenantId, mode],
    );
  });
}

/**
 * Saves a parlour's wording as the operator, as if somebody there approved
 * it now. Returns what an inbox item has to name: the template and the
 * moment it was approved.
 */
export async function saveFixtureTemplate(
  tenantId: string,
  kind: "PREMIUM_RECEIVED" | "MISSED_PREMIUM",
  body: string,
): Promise<{ id: string; approvedAt: Date }> {
  return asOperator(tenantId, async (q) => {
    const { rows } = await q(
      `INSERT INTO "MessageTemplate" ("id", "tenantId", "kind", "body", "approvedAt")
       VALUES (gen_random_uuid(), $1, $2::"MessageKind", $3, app_now_utc())
       ON CONFLICT ("tenantId", "kind") DO UPDATE SET "body" = EXCLUDED."body", "approvedAt" = EXCLUDED."approvedAt"
       RETURNING "id", (extract(epoch FROM "approvedAt") * 1000)::bigint AS "approvedMs"`,
      [tenantId, kind, body],
    );
    return { id: rows[0].id as string, approvedAt: new Date(Number(rows[0].approvedMs)) };
  });
}

/**
 * A phone enrolled for a member, signed in now: the code it used, the phone
 * and a session, as the operator writes them. No PIN and no cookie, so it
 * opens nothing in a browser; it is what a permission or a member's own
 * transaction names. member-login.test.ts enrols through the real code.
 */
export async function enrolFixturePhone(
  tenantId: string,
  memberId: string,
  opts: { deviceExpiresAt?: Date } = {},
): Promise<MemberPrincipal> {
  return asOperator(tenantId, async (q) => {
    const issuer = await q(`SELECT "id" FROM "User" WHERE "tenantId" = $1 ORDER BY "createdAt", "id" LIMIT 1`, [
      tenantId,
    ]);
    if (issuer.rowCount === 0) throw new Error(`enrolFixturePhone: parlour ${tenantId} has nobody to issue a code.`);
    const code = await q(
      `INSERT INTO "MemberAccessCode" ("id", "tenantId", "memberId", "codeHash", "issuedByUserId", "issuedAt", "expiresAt", "usedAt")
       VALUES (gen_random_uuid(), $1, $2, $3, $4, app_now_utc(), app_now_utc() + interval '7 days', app_now_utc())
       RETURNING "id"`,
      [tenantId, memberId, `fixture-code-${randomUUID()}`, issuer.rows[0].id],
    );
    const device = await q(
      `INSERT INTO "MemberDevice" ("id", "tenantId", "memberId", "accessCodeId", "tokenHash", "pinHash", "enrolledAt", "expiresAt")
       VALUES (gen_random_uuid(), $1, $2, $3, $4, '$argon2id$v=19$m=65536,t=3,p=4$fixture$fixture', app_now_utc(),
               COALESCE($5::timestamptz AT TIME ZONE 'UTC', app_now_utc() + make_interval(secs => $6)))
       RETURNING "id"`,
      [
        tenantId,
        memberId,
        code.rows[0].id,
        `fixture-device-${randomUUID()}`,
        opts.deviceExpiresAt?.toISOString() ?? null,
        MEMBER_DEVICE_TTL_MS / 1000,
      ],
    );
    const session = await q(
      `INSERT INTO "MemberSession" ("id", "tenantId", "memberId", "deviceId", "tokenHash", "createdAt", "expiresAt")
       VALUES (gen_random_uuid(), $1, $2, $3, $4, app_now_utc(), app_now_utc() + make_interval(secs => $5))
       RETURNING "id"`,
      [tenantId, memberId, device.rows[0].id, `fixture-session-${randomUUID()}`, MEMBER_SESSION_TTL_MS / 1000],
    );
    return {
      tenantId,
      memberId,
      deviceId: device.rows[0].id as string,
      sessionId: session.rows[0].id as string,
    };
  });
}

/**
 * Opens the member app in a parlour: DEMO, with messages in demonstration
 * mode, the only place milestone 2 opens it. Returns the undo, for a
 * `finally`: the parlour goes back to the kind and mode it had, kind first,
 * because a DEMO parlour refuses LIVE messages.
 */
export async function openMemberApp(tenantId: string): Promise<() => Promise<void>> {
  const before = await asOperator(tenantId, async (q) => ({
    kind: (await q(`SELECT "kind"::text AS kind FROM "Tenant" WHERE "id" = $1`, [tenantId])).rows[0]?.kind as
      | "LIVE"
      | "DEMO"
      | undefined,
    mode: (await q(`SELECT "mode"::text AS mode FROM "MessageSettings" WHERE "tenantId" = $1`, [tenantId])).rows[0]
      ?.mode as string | undefined,
  }));
  await setTenantKind(tenantId, "DEMO");
  await setMessageMode(tenantId, "DEMONSTRATION");
  return async () => {
    if (before.kind) await setTenantKind(tenantId, before.kind);
    await asOperator(tenantId, async (q) => {
      if (before.mode === undefined) {
        await q(`DELETE FROM "MessageSettings" WHERE "tenantId" = $1`, [tenantId]);
      } else {
        await q(`UPDATE "MessageSettings" SET "mode" = $2::"MessageMode" WHERE "tenantId" = $1`, [tenantId, before.mode]);
      }
    });
  };
}

export type FixtureReceipt = { premiumEventId: string; messageId: string; inboxItemId: string };

/**
 * A premium received, its receipt written for the member's app, and that
 * receipt placed in their inbox, from the parlour's PREMIUM_RECEIVED wording
 * as it stands. The member app has to be open, the wording saved, and the
 * family not held (on cover, not stopped, no open case or claim): the
 * guards refuse anything else, here as for the office.
 *
 * A new premium is recorded for it unless `premiumEventId` names one the
 * test already has, so a test counting a member's premiums is not
 * surprised by one more.
 */
export async function placeFixtureReceipt(
  tenantId: string,
  memberId: string,
  opts: { premiumEventId?: string } = {},
): Promise<FixtureReceipt> {
  return asOperator(tenantId, async (q) => {
    const period = "2026-09";
    const body = "A receipt placed for a test.";
    const premium = opts.premiumEventId
      ? { rows: [{ id: opts.premiumEventId }] }
      : await q(
          `INSERT INTO "PremiumEvent" ("id", "tenantId", "memberId", "kind", "amountCents", "period", "method")
           VALUES (gen_random_uuid(), $1, $2, 'RECEIVED', 15000, $3, 'CASH') RETURNING "id"`,
          [tenantId, memberId, period],
        );
    const message = await q(
      `INSERT INTO "MemberMessage" ("id", "tenantId", "memberId", "kind", "period", "channel", "body", "status", "demonstration", "premiumEventId")
       VALUES (gen_random_uuid(), $1, $2, 'PREMIUM_RECEIVED', $3, 'APP', $4, 'WAITING', false, $5) RETURNING "id"`,
      [tenantId, memberId, period, body, premium.rows[0].id],
    );
    const item = await q(
      `INSERT INTO "MemberInboxItem" ("id", "tenantId", "memberId", "messageId", "kind", "period", "body",
                                     "templateId", "templateApprovedAt", "templateSha256")
       SELECT gen_random_uuid(), $1, $2, $3, 'PREMIUM_RECEIVED', $4, $5,
              t."id", t."approvedAt", encode(sha256(convert_to(t."body", 'UTF8')), 'hex')
       FROM "MessageTemplate" t
       WHERE t."tenantId" = $1 AND t."kind" = 'PREMIUM_RECEIVED'
       RETURNING "id"`,
      [tenantId, memberId, message.rows[0].id, period, body],
    );
    if (item.rowCount === 0) {
      throw new Error(`placeFixtureReceipt: parlour ${tenantId} has no PREMIUM_RECEIVED wording. saveFixtureTemplate first.`);
    }
    return {
      premiumEventId: premium.rows[0].id as string,
      messageId: message.rows[0].id as string,
      inboxItemId: item.rows[0].id as string,
    };
  });
}

/**
 * The key id a fixture permission names: sixteen hex characters, as a real
 * one is (src/lib/push/vapid.ts), and nobody's key. All zeros on purpose,
 * because a varied sixteen-character string beside the word "key" is what
 * the secret scanner reads as a leaked API key, and it is right to.
 */
export const FIXTURE_KEY_ID = "0000000000000000";

/** A push address and keys shaped as a browser gives them: a 65-byte P-256 point and a 16-byte secret. */
export function fixturePushAddress(host = "fcm.googleapis.com"): { endpoint: string; p256dh: string; auth: string } {
  const point = randomBytes(65);
  point[0] = 0x04;
  return {
    endpoint: `https://${host}/fcm/send/${randomUUID()}`,
    p256dh: point.toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

/** A phone signed in now allowing notifications, as the operator writes it. Returns the permission's id. */
export async function allowFixtureNotifications(
  phone: MemberPrincipal,
  address: { endpoint: string; p256dh: string; auth: string } = fixturePushAddress(),
): Promise<string> {
  return asOperator(phone.tenantId, async (q) => {
    const { rows } = await q(
      `INSERT INTO "MemberPushSubscription" ("id", "tenantId", "memberId", "deviceId", "allowedInSessionId",
                                            "endpoint", "p256dh", "auth", "serviceHost", "vapidKeyId",
                                            "consentText", "expiresAt")
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9,
               'A test phone allowed notifications.', app_now_utc() + interval '12 hours')
       RETURNING "id"`,
      [
        phone.tenantId,
        phone.memberId,
        phone.deviceId,
        phone.sessionId,
        address.endpoint,
        address.p256dh,
        address.auth,
        new URL(address.endpoint).hostname,
        FIXTURE_KEY_ID,
      ],
    );
    return rows[0].id as string;
  });
}

/** An attempt recorded as skipped, the one kind the guard lets through without a live phone. */
export async function recordFixtureAttempt(
  tenantId: string,
  memberId: string,
  subscriptionId: string,
  inboxItemId: string,
): Promise<string> {
  return asOperator(tenantId, async (q) => {
    const { rows } = await q(
      `INSERT INTO "MemberPushAttempt" ("id", "tenantId", "memberId", "subscriptionId", "inboxItemId", "status", "reason")
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'SKIPPED', 'QUIET_HOURS') RETURNING "id"`,
      [tenantId, memberId, subscriptionId, inboxItemId],
    );
    return rows[0].id as string;
  });
}
