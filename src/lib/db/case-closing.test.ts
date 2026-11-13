/**
 * Closing a funeral case, and reopening it (migration 20261023110000),
 * against the real database: who may, what it refuses, and what the
 * database keeps whatever the application asks.
 *
 *   npx tsx --test src/lib/db/case-closing.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { AccessDeniedError, CASE_CLOSED_SENTENCE, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  CASE_A,
  TENANT_A,
  USER_A,
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";

const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const admin: Actor = { ...owner, role: "ADMIN" };
const staff: Actor = { ...owner, role: "STAFF" };
const context = { purpose: "test: closing a funeral case", route: "/cases" };

let app: Pool;

before(async () => {
  app = appPool();
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
});

after(async () => {
  await clearFixtures();
  await app.end();
  await closeAdminPool();
  await disconnect();
});

async function fileOf(actor: Actor = owner) {
  const file = await withActor(actor, context, (dal) => dal.cases.byId(CASE_A));
  assert.ok(file);
  return file;
}

async function auditMeta(): Promise<Record<string, unknown>[]> {
  const { rows } = await asOperator(TENANT_A.id, (q) =>
    q(
      `SELECT "meta" FROM "AuditLog" WHERE "entity" = 'Case' AND "entityId" = $1 AND "action" = 'UPDATE' ORDER BY "at"`,
      [CASE_A],
    ),
  );
  return rows.map((row) => row.meta as Record<string, unknown>);
}

describe("closing a funeral case", () => {
  it("closes in the owner's name, at the database's time, and records it", async () => {
    const before = Date.now();
    await withActor(owner, context, (dal) => dal.cases.close(CASE_A));
    const file = await fileOf();
    assert.equal(file.status, "CLOSED");
    assert.equal(file.closedByUserId, USER_A.id);
    assert.equal(file.closedBy?.name, USER_A.name);
    assert.ok(file.closedAt && file.closedAt.getTime() >= before - 5_000);
    assert.deepEqual(await auditMeta(), [{ closed: true, outstandingCents: null }]);
  });

  it("lets an admin close, and refuses staff", async () => {
    await assert.rejects(
      withActor(staff, context, (dal) => dal.cases.close(CASE_A)),
      AccessDeniedError,
    );
    await withActor(admin, context, (dal) => dal.cases.close(CASE_A));
    assert.equal((await fileOf()).status, "CLOSED");
  });

  it("refuses closing a case twice", async () => {
    await withActor(owner, context, (dal) => dal.cases.close(CASE_A));
    await assert.rejects(
      withActor(owner, context, (dal) => dal.cases.close(CASE_A)),
      /already closed/,
    );
  });

  it("refuses closing while the deceased is still in the cold room", async () => {
    await withActor(owner, context, (dal) =>
      dal.cases.admitToMortuary(CASE_A, { location: "Shelf 2", nextDestination: "Home village" }),
    );
    await assert.rejects(
      withActor(owner, context, (dal) => dal.cases.close(CASE_A)),
      /still in the cold room/,
    );
    assert.notEqual((await fileOf()).status, "CLOSED");
  });

  it("takes no new line or service once closed, and still takes a payment", async () => {
    await withActor(owner, context, (dal) => dal.cases.close(CASE_A));
    await assert.rejects(
      withActor(owner, context, (dal) =>
        dal.cases.addLine(CASE_A, { kind: "COFFIN", description: "Pine coffin", quantity: 1 }),
      ),
      { message: CASE_CLOSED_SENTENCE },
    );
    await assert.rejects(
      withActor(owner, context, (dal) =>
        dal.cases.scheduleService(CASE_A, { startsAt: new Date("2026-11-07T08:00:00Z"), venue: "Church hall" }),
      ),
      { message: CASE_CLOSED_SENTENCE },
    );
    await withActor(owner, context, (dal) =>
      dal.cases.recordPayment(CASE_A, { kind: "RECEIVED", amountCents: 50_000, method: "CASH" }),
    );
    assert.equal((await fileOf()).payments.length, 1);
  });

  it("refuses a line written straight to the database on a closed case", async () => {
    await withActor(owner, context, (dal) => dal.cases.close(CASE_A));
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "CaseLine" ("id", "tenantId", "caseId", "kind", "description", "quantity")
           VALUES (gen_random_uuid(), $1, $2, 'COFFIN', 'Pine coffin', 1)`,
          [TENANT_A.id, CASE_A],
        ),
      ),
      /This case is closed/,
    );
  });

  it("refuses a case closed by nobody, and keeps the caller's time out of it", async () => {
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`UPDATE "Case" SET "status" = 'CLOSED' WHERE "id" = $1`, [CASE_A])),
      /closed by a named person/,
    );
    await asTenant(app, TENANT_A.id, (q) =>
      q(
        `UPDATE "Case" SET "status" = 'CLOSED', "closedByUserId" = $2, "closedAt" = '2020-01-01' WHERE "id" = $1`,
        [CASE_A, USER_A.id],
      ),
    );
    const file = await fileOf();
    assert.ok(file.closedAt && file.closedAt.getUTCFullYear() >= 2026, "the database's time, not 2020");
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(`UPDATE "Case" SET "closedAt" = '2020-01-01' WHERE "id" = $1`, [CASE_A]),
      ),
      /recorded once/,
    );
  });
});

describe("reopening a closed case", () => {
  it("reopens for the owner with a reason, clears the closing, and puts the reason on the record", async () => {
    await withActor(owner, context, (dal) => dal.cases.close(CASE_A));
    await withActor(owner, context, (dal) => dal.cases.reopen(CASE_A, "  The family asked for a tombstone unveiling.  "));
    const file = await fileOf();
    assert.equal(file.status, "IN_PROGRESS");
    assert.equal(file.closedAt, null);
    assert.equal(file.closedByUserId, null);
    const last = (await auditMeta()).at(-1);
    assert.equal(last?.reopened, true);
    assert.equal(last?.reason, "The family asked for a tombstone unveiling.");
    assert.equal(typeof last?.closedAt, "string");

    await withActor(owner, context, (dal) =>
      dal.cases.addLine(CASE_A, { kind: "OTHER", description: "Unveiling tent", quantity: 1 }),
    );
  });

  it("refuses an admin, an empty reason, and a case that is not closed", async () => {
    await assert.rejects(
      withActor(owner, context, (dal) => dal.cases.reopen(CASE_A, "Because")),
      /not closed/,
    );
    await withActor(owner, context, (dal) => dal.cases.close(CASE_A));
    await assert.rejects(
      withActor(admin, context, (dal) => dal.cases.reopen(CASE_A, "Because")),
      AccessDeniedError,
    );
    await assert.rejects(
      withActor(owner, context, (dal) => dal.cases.reopen(CASE_A, "   ")),
      /Say why/,
    );
    assert.equal((await fileOf()).status, "CLOSED");
  });
});
