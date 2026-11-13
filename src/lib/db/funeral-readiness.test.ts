/**
 * Before the funeral, against the real database, with two parlours: the
 * schedule reads this parlour's files only and leaves a closed one out,
 * each file it reads has its own audit row, a service the family moved is
 * changed in place with what changed on the record, and a burial order
 * printed before the move is then said to need printing again.
 *
 *   npx tsx --test src/lib/db/funeral-readiness.test.ts
 */
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { readinessOfFile } from "@/lib/funeral-readiness";
import {
  CASE_A,
  CASE_B,
  DRIVER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const driver: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const context = { purpose: "test: before the funeral", route: "/schedule" };

const SATURDAY = new Date("2026-11-14T08:00:00Z");
const MOVED = new Date("2026-11-14T10:00:00Z");

beforeEach(async () => {
  await seedTwoTenants();
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

async function scheduled(): Promise<string> {
  const service = await withActor(ownerA, context, (dal) =>
    dal.cases.scheduleService(CASE_A, { startsAt: SATURDAY, venue: "St Mark's, Jane Furse", cemetery: "Jane Furse cemetery" }),
  );
  return service.id;
}

describe("what the schedule reads before a funeral", () => {
  it("reads this parlour's files only, one audit row each, and leaves a closed one out", async () => {
    const files = await withActor(ownerA, context, (dal) => dal.cases.readiness([CASE_A, CASE_B, CASE_A]));
    assert.deepEqual(files.map((file) => file.id), [CASE_A], "parlour B's file is not read from parlour A");
    const audit = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "entityId" FROM "AuditLog" WHERE "entity" = 'Case' AND "action" = 'READ' AND "meta"->>'for' = 'before the funeral'`),
    );
    assert.deepEqual(audit.rows.map((row) => row.entityId), [CASE_A]);

    await withActor(ownerA, context, (dal) => dal.cases.close(CASE_A));
    assert.deepEqual(await withActor(ownerA, context, (dal) => dal.cases.readiness([CASE_A])), []);
  });

  it("is closed to a driver", async () => {
    await assert.rejects(withActor(driver, context, (dal) => dal.cases.readiness([CASE_A])), AccessDeniedError);
  });
});

describe("a service the family moved", () => {
  it("is changed in place, names what changed on the record, and leaves the printed burial order out of date", async () => {
    const serviceId = await scheduled();
    await withActor(ownerA, context, (dal) => dal.cases.issueDocument(CASE_A, { kind: "BURIAL_ORDER" }));

    const before = await withActor(ownerA, context, (dal) => dal.cases.readiness([CASE_A]));
    const service = { startsAt: SATURDAY, venue: "St Mark's, Jane Furse", cemetery: "Jane Furse cemetery", staffNotes: null, vehicleNotes: null, assignedStaff: null, assignedVehicle: null };
    const printed = readinessOfFile(before[0], service, before[0].approvedTribute).find((check) => check.key === "BURIAL_ORDER");
    assert.equal(printed?.tone, "done");

    const moved = await withActor(ownerA, context, (dal) =>
      dal.cases.changeService(serviceId, { startsAt: MOVED, venue: "St Mark's, Jane Furse", cemetery: "Jane Furse cemetery" }),
    );
    assert.equal(moved.id, serviceId, "the same service, not a second one");
    const { rows: services } = await asOperator(TENANT_A.id, (q) => q(`SELECT "startsAt" FROM "ServiceEvent" WHERE "caseId" = $1`, [CASE_A]));
    assert.equal(services.length, 1);
    assert.equal((services[0].startsAt as Date).toISOString(), MOVED.toISOString());

    const { rows: audit } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'ServiceEvent' AND "action" = 'UPDATE' AND "entityId" = $1`, [serviceId]),
    );
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0].meta, {
      caseId: CASE_A,
      changed: "startsAt",
      startsAt: MOVED.toISOString(),
      wasStartsAt: SATURDAY.toISOString(),
    });

    const after = await withActor(ownerA, context, (dal) => dal.cases.readiness([CASE_A]));
    const stale = readinessOfFile(after[0], { ...service, startsAt: MOVED }, null).find((check) => check.key === "BURIAL_ORDER");
    assert.equal(stale?.tone, "look");
    assert.match(stale?.detail ?? "", /before the day or time changed\. Print it again/);
  });

  it("writes nothing when nothing changed, and refuses another parlour's service and a closed case", async () => {
    const serviceId = await scheduled();
    await withActor(ownerA, context, (dal) =>
      dal.cases.changeService(serviceId, { startsAt: SATURDAY, venue: " St Mark's, Jane Furse ", cemetery: "Jane Furse cemetery" }),
    );
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT 1 FROM "AuditLog" WHERE "entity" = 'ServiceEvent' AND "action" = 'UPDATE'`),
    );
    assert.equal(rows.length, 0, "the same service saved again is not a change");

    await assert.rejects(
      withActor(ownerB, context, (dal) => dal.cases.changeService(serviceId, { startsAt: MOVED, venue: "Elsewhere" })),
      /not on this parlour's schedule/,
    );

    await withActor(ownerA, context, (dal) => dal.cases.close(CASE_A));
    await assert.rejects(
      withActor(ownerA, context, (dal) => dal.cases.changeService(serviceId, { startsAt: MOVED, venue: "St Mark's, Jane Furse" })),
      /closed/i,
    );
  });

  it("is closed to a driver", async () => {
    const serviceId = await scheduled();
    await assert.rejects(
      withActor(driver, context, (dal) => dal.cases.changeService(serviceId, { startsAt: MOVED, venue: "St Mark's, Jane Furse" })),
      AccessDeniedError,
    );
  });
});
