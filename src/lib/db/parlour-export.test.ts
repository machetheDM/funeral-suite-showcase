/**
 * An owner can take this parlour's records: every table, with no sign-in
 * secrets and no other parlour's people. And the build fails when a table
 * or a column is added that nobody has put in the file or left out of it
 * with a reason (src/lib/parlour-export.ts).
 *
 *   npx tsx --test src/lib/db/parlour-export.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  EXPORTED_COLUMNS,
  EXPORTED_TABLES,
  NOT_EXPORTED_TABLES,
  columnDecided,
  decidedTables,
  exportCarriesSecrets,
} from "@/lib/parlour-export";
import { withActor } from "./dal";
import { AccessDeniedError } from "./authorize";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  DRIVER_A,
  MEMBER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  allowFixtureNotifications,
  asOperator,
  enrolFixturePhone,
  fixturePushAddress,
  openMemberApp,
  seedTwoTenants,
  setUserPasswordHash,
  clearFixtures,
  closeAdminPool,
} from "./test-support";

const ownerA: Actor = {
  userId: USER_A.id,
  tenantId: TENANT_A.id,
  email: USER_A.email,
  role: "OWNER",
};
const ownerB: Actor = {
  userId: USER_B.id,
  tenantId: TENANT_B.id,
  email: USER_B.email,
  role: "OWNER",
};
const driverA: Actor = {
  userId: DRIVER_A.id,
  tenantId: TENANT_A.id,
  email: DRIVER_A.email,
  role: "DRIVER",
};
const purpose = { purpose: "download this parlour's records", route: "/export/parlour" };
const download = (actor: Actor = ownerA) => withActor(actor, purpose, (dal) => dal.account.exportRecords());

before(async () => {
  await seedTwoTenants();
});
beforeEach(async () => {
  await seedTwoTenants();
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

/** What the database itself says a parlour's tables and their columns are. */
async function tenantColumns(): Promise<Map<string, string[]>> {
  const { rows } = await asOperator(TENANT_A.id, (q) =>
    q(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name IN (SELECT table_name FROM information_schema.columns
                            WHERE table_schema = current_schema() AND column_name = 'tenantId')
       ORDER BY table_name, ordinal_position`,
    ),
  );
  const tables = new Map<string, string[]>();
  for (const row of rows) {
    const table = row.table_name as string;
    tables.set(table, [...(tables.get(table) ?? []), row.column_name as string]);
  }
  return tables;
}

describe("exporting a parlour's records", () => {
  it("holds this parlour's book and cases, and nobody of the other parlour's", async () => {
    const file = await download();
    assert.equal(file.version, 2);
    assert.equal(file.parlour.slug, TENANT_A.slug);
    assert.equal(file.tables.Member.some((member) => member.fullName === "Thandi Mokoena"), true);
    assert.equal(file.tables.Case.some((kase) => kase.reference === "A-C-001"), true);
    assert.equal(file.tables.Deceased.some((person) => person.fullName === "Nomsa Mokoena"), true);
    const json = JSON.stringify(file);
    assert.equal(json.includes("Sipho Ndlovu"), false);
    assert.equal(json.includes("Jabulani Ndlovu"), false);
    assert.equal(json.includes(TENANT_B.id), false);
  });

  it("holds every table it names, each with the columns it names and no others", async () => {
    const file = await download();
    assert.deepEqual(Object.keys(file.tables).sort(), [...EXPORTED_TABLES].sort());
    const member = file.tables.Member.find((row) => row.id === MEMBER_A);
    assert.deepEqual(Object.keys(member ?? {}).sort(), [...EXPORTED_COLUMNS.Member].sort());
    assert.equal("tenantId" in (member ?? {}), false);
  });

  it("carries no sign-in secret, with a password set, a phone enrolled and notifications allowed", async () => {
    await setUserPasswordHash(TENANT_A.id, USER_A.id, "$argon2id$v=19$m=65536,t=3,p=4$export-test$secret");
    const close = await openMemberApp(TENANT_A.id);
    try {
      const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
      const address = fixturePushAddress();
      await allowFixtureNotifications(phone, address);
      const json = JSON.stringify(await download());
      assert.equal(exportCarriesSecrets(json), false);
      assert.equal(json.includes("export-test$secret"), false, "the password hash's value");
      assert.equal(json.includes("fixture-device-"), false, "the phone's token hash");
      assert.equal(json.includes("fixture-session-"), false, "the phone's session token hash");
      assert.equal(json.includes(address.p256dh), false, "the phone's push key");
      assert.equal(json.includes(address.endpoint), false, "the phone's push address");
    } finally {
      await close();
    }
  });

  it("treats a phone's push key as a secret", () => {
    assert.equal(exportCarriesSecrets('{"p256dh":"x"}'), true);
  });

  it("writes a day as a day, an amount as a number, and a time in UTC", async () => {
    await asOperator(TENANT_A.id, (q) =>
      q(
        `INSERT INTO "PremiumEvent" ("id", "tenantId", "memberId", "kind", "amountCents", "period", "method", "recordedByUserId", "createdAt")
         VALUES (gen_random_uuid(), $1, $2, 'RECEIVED', 15000, '2026-09', 'CASH', $3, '2026-09-03 08:15:00')`,
        [TENANT_A.id, MEMBER_A, USER_A.id],
      ),
    );
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Member" SET "coverStartedOn" = '2025-01-01' WHERE "id" = $1`, [MEMBER_A]),
    );
    const file = await download();
    const [premium] = file.tables.PremiumEvent;
    assert.equal(premium.amountCents, 15000);
    assert.equal(premium.createdAt, "2026-09-03T08:15:00.000Z");
    assert.equal(file.tables.Member.find((row) => row.id === MEMBER_A)?.coverStartedOn, "2025-01-01");
  });

  it("puts the download on the record, with how much it held", async () => {
    const file = await download();
    const rows = Object.values(file.tables).reduce((sum, list) => sum + list.length, 0);
    const { rows: audit } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'Tenant' AND "action" = 'READ' AND "meta"->>'export' = 'records'`),
    );
    assert.equal(audit.length, 1);
    assert.equal((audit[0].meta as { rows: number }).rows, rows);
  });

  it("refuses a driver, and gives the other owner only their own parlour", async () => {
    await assert.rejects(() => download(driverA), AccessDeniedError);
    const other = await download(ownerB);
    assert.equal(other.parlour.slug, TENANT_B.slug);
    assert.equal(other.tables.Member.some((member) => member.fullName === "Thandi Mokoena"), false);
  });
});

describe("what leaves the building is decided, table by table and column by column", () => {
  it("has every table of a parlour's either in the file or left out with a reason", async () => {
    const inDatabase = [...(await tenantColumns()).keys()].sort();
    const undecided = inDatabase.filter((table) => !decidedTables().includes(table));
    assert.deepEqual(undecided, [], "add each to EXPORTED_COLUMNS or NOT_EXPORTED_TABLES in src/lib/parlour-export.ts");
    const gone = decidedTables().filter((table) => !inDatabase.includes(table));
    assert.deepEqual(gone, [], "these are named in src/lib/parlour-export.ts but no longer in the database");
    assert.deepEqual(
      EXPORTED_TABLES.filter((table) => table in NOT_EXPORTED_TABLES),
      [],
      "a table is in the file or out of it, not both",
    );
  });

  it("has every column of an exported table either in the file or left out with a reason", async () => {
    const columns = await tenantColumns();
    const undecided = EXPORTED_TABLES.flatMap((table) =>
      (columns.get(table) ?? []).filter((column) => !columnDecided(table, column)).map((column) => `${table}.${column}`),
    );
    assert.deepEqual(undecided, [], "add each to its table in EXPORTED_COLUMNS, or to LEFT_OUT_COLUMNS with the reason");
    const missing = EXPORTED_TABLES.flatMap((table) =>
      EXPORTED_COLUMNS[table].filter((column) => !(columns.get(table) ?? []).includes(column)).map((column) => `${table}.${column}`),
    );
    assert.deepEqual(missing, [], "named in EXPORTED_COLUMNS but not in the database");
  });

  it("names no sign-in secret among the columns that go out", () => {
    const named = JSON.stringify(EXPORTED_COLUMNS);
    assert.equal(exportCarriesSecrets(named), false);
  });
});
