/**
 * Taps from the tablet (migration 20261024120000), against the real
 * database: a tap sent twice is one row, the tablet's clock is bounded, a
 * cancelled job takes nothing, Collected finishes the job, and nothing is
 * rewritten.
 *
 *   npx tsx --test src/lib/db/collection-events.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  DRIVER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
  setTenantKind,
} from "./test-support";
import { FIELD_REFUSALS, type FieldEventInput } from "@/lib/field/run";

const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const driver: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const context = { purpose: "test: taps from the tablet", route: "/field/sync" };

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

async function openJob(reference = "A-FIELD-1", consent = true): Promise<string> {
  const opened = await withActor(owner, context, (dal) =>
    dal.cases.openFromFirstCall({
      reference,
      deceased: { fullName: "Nomsa Mokoena" },
      informant: { fullName: "Palesa Mokoena", phone: "0820000001", contactConsent: consent, marketingConsent: false },
      collection: { collectFrom: "Groblersdal Hospital", deliverTo: "Parlour" },
    }),
  );
  return opened.collectionJobs[0].id;
}

function tapOn(jobId: string, overrides: Partial<FieldEventInput> = {}): FieldEventInput {
  return { id: randomUUID(), jobId, kind: "ARRIVED", happenedAt: new Date().toISOString(), ...overrides };
}

async function eventsOn(jobId: string) {
  const { rows } = await asOperator(TENANT_A.id, (q) =>
    q(`SELECT "id", "kind", "note", "recordedByUserId" FROM "CollectionEvent" WHERE "collectionJobId" = $1`, [jobId]),
  );
  return rows;
}

describe("a tap from the tablet", () => {
  it("is stored once however many times the tablet sends it, in the driver's name", async () => {
    const jobId = await openJob();
    const tap = tapOn(jobId);
    assert.equal(await withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tap)), "stored");
    assert.equal(await withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tap)), "already");
    const rows = await eventsOn(jobId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].recordedByUserId, DRIVER_A.id);
  });

  it("is stored once when two copies arrive at the same moment", async () => {
    const jobId = await openJob();
    const tap = tapOn(jobId, { kind: "COLLECTED" });
    const results = await Promise.all([
      withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tap)),
      withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tap)),
    ]);
    assert.deepEqual([...results].sort(), ["already", "stored"]);
    assert.equal((await eventsOn(jobId)).length, 1);
  });

  it("refuses an id already used for something else, rather than calling it the same tap", async () => {
    const jobId = await openJob();
    const tap = tapOn(jobId);
    await withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tap));
    await assert.rejects(
      withActor(driver, context, (dal) => dal.collectionJobs.recordEvent({ ...tap, kind: "COLLECTED" })),
      { message: FIELD_REFUSALS.notStored },
    );
    await assert.rejects(
      withActor(owner, context, (dal) => dal.collectionJobs.recordEvent(tap)),
      { message: FIELD_REFUSALS.notStored },
    );
  });

  it("finishes the job on Collected, so it leaves the open run", async () => {
    const jobId = await openJob();
    await withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tapOn(jobId, { kind: "COLLECTED" })));
    const run = await withActor(driver, context, (dal) => dal.collectionJobs.openRun());
    assert.equal(run.some((job) => job.id === jobId), false);
    const field = await withActor(driver, context, (dal) => dal.collectionJobs.fieldRun());
    const done = field.jobs.find((job) => job.id === jobId);
    assert.equal(done?.status, "DONE", "today's done job is still on the tablet");
    assert.equal(done?.events[0].kind, "COLLECTED");
  });

  it("bounds the tablet's clock, in the application and in the database", async () => {
    const jobId = await openJob();
    const ahead = new Date(Date.now() + 60 * 60_000).toISOString();
    const old = new Date(Date.now() - 15 * 86_400_000).toISOString();
    await assert.rejects(
      withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tapOn(jobId, { happenedAt: ahead }))),
      { message: FIELD_REFUSALS.clockAhead },
    );
    await assert.rejects(
      withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tapOn(jobId, { happenedAt: old }))),
      { message: FIELD_REFUSALS.tooOld },
    );
    for (const happenedAt of [ahead, old]) {
      await assert.rejects(
        asTenant(app, TENANT_A.id, (q) =>
          q(
            `INSERT INTO "CollectionEvent" ("id", "tenantId", "collectionJobId", "kind", "happenedAt", "recordedByUserId")
             VALUES (gen_random_uuid(), $1, $2, 'ARRIVED', $3, $4)`,
            [TENANT_A.id, jobId, happenedAt, DRIVER_A.id],
          ),
        ),
        /clock is ahead|fourteen days ago/,
      );
    }
    // An hour behind is a tablet that had no signal for an hour: kept, at the tablet's time.
    const behind = new Date(Date.now() - 60 * 60_000).toISOString();
    await withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tapOn(jobId, { happenedAt: behind })));
    const field = await withActor(driver, context, (dal) => dal.collectionJobs.fieldRun());
    assert.equal(field.jobs.find((job) => job.id === jobId)?.events[0].happenedAt, behind);
  });

  it("refuses a tap on a job the office cancelled", async () => {
    const jobId = await openJob();
    await asOperator(TENANT_A.id, (q) => q(`UPDATE "CollectionJob" SET "status" = 'CANCELLED' WHERE "id" = $1`, [jobId]));
    await assert.rejects(
      withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tapOn(jobId))),
      { message: FIELD_REFUSALS.cancelled },
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "CollectionEvent" ("id", "tenantId", "collectionJobId", "kind", "happenedAt", "recordedByUserId")
           VALUES (gen_random_uuid(), $1, $2, 'ARRIVED', now(), $3)`,
          [TENANT_A.id, jobId, DRIVER_A.id],
        ),
      ),
      /cancelled this collection/,
    );
  });

  it("needs words for a note, and keeps a tap as it was sent", async () => {
    const jobId = await openJob();
    await assert.rejects(
      withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tapOn(jobId, { kind: "NOTE", note: "   " }))),
      /Write the note/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "CollectionEvent" ("id", "tenantId", "collectionJobId", "kind", "note", "happenedAt", "recordedByUserId")
           VALUES (gen_random_uuid(), $1, $2, 'NOTE', '   ', now(), $3)`,
          [TENANT_A.id, jobId, DRIVER_A.id],
        ),
      ),
      /CollectionEvent_note_when_a_note/,
    );
    await withActor(driver, context, (dal) =>
      dal.collectionJobs.recordEvent(tapOn(jobId, { kind: "NOTE", note: "Gate locked, family on the way." })),
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`UPDATE "CollectionEvent" SET "note" = 'x' WHERE "collectionJobId" = $1`, [jobId])),
      /permission denied/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`DELETE FROM "CollectionEvent" WHERE "collectionJobId" = $1`, [jobId])),
      /permission denied/,
    );
  });

  it("refuses another parlour's job, and stays out of another parlour's run", async () => {
    const jobId = await openJob();
    await assert.rejects(
      withActor(ownerB, context, (dal) => dal.collectionJobs.recordEvent(tapOn(jobId))),
      { message: FIELD_REFUSALS.noJob },
    );
    const run = await withActor(ownerB, context, (dal) => dal.collectionJobs.fieldRun());
    assert.equal(run.jobs.some((job) => job.id === jobId), false);
  });
});

describe("the run the tablet carries", () => {
  it("names the deceased and the places, and the family's number only with their consent", async () => {
    const consenting = await openJob("A-FIELD-2", true);
    const notConsenting = await openJob("A-FIELD-3", false);
    const run = await withActor(driver, context, (dal) => dal.collectionJobs.fieldRun());
    assert.equal(run.userId, DRIVER_A.id);
    const yes = run.jobs.find((job) => job.id === consenting);
    const no = run.jobs.find((job) => job.id === notConsenting);
    assert.equal(yes?.deceasedName, "Nomsa Mokoena");
    assert.equal(yes?.collectFrom, "Groblersdal Hospital");
    assert.deepEqual(yes?.informant, { name: "Palesa Mokoena", phone: "0820000001", dial: "tel:0820000001" });
    assert.equal(no?.informant, null);
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "actorId" = $1 AND "action" = 'READ' AND "meta"->>'field' = 'true'`, [DRIVER_A.id]),
    );
    assert.equal(rows.length, 1, "what the tablet carried away is on the record");
  });

  it("shows a demo parlour's made-up number marked, and never offers to dial it", async () => {
    const jobId = await openJob("A-FIELD-4", true);
    await setTenantKind(TENANT_A.id, "DEMO");
    const run = await withActor(driver, context, (dal) => dal.collectionJobs.fieldRun());
    assert.deepEqual(run.jobs.find((job) => job.id === jobId)?.informant, {
      name: "Palesa Mokoena",
      phone: "0820000001 (demo number)",
      dial: null,
    });
  });
});

describe("the taps as the office reads them", () => {
  it("are on the case file, oldest first, with who made them and both clocks", async () => {
    const jobId = await openJob("A-FIELD-5");
    const arrived = new Date(Date.now() - 40 * 60_000).toISOString();
    await withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tapOn(jobId, { kind: "COLLECTED" })));
    await withActor(driver, context, (dal) => dal.collectionJobs.recordEvent(tapOn(jobId, { happenedAt: arrived })));
    const { rows } = await asOperator(TENANT_A.id, (q) => q(`SELECT "caseId" FROM "CollectionJob" WHERE "id" = $1`, [jobId]));
    const file = await withActor(owner, context, (dal) => dal.cases.byId(String(rows[0].caseId)));
    const events = file?.collectionJobs.find((job) => job.id === jobId)?.events ?? [];
    assert.deepEqual(
      events.map((event) => event.kind),
      ["ARRIVED", "COLLECTED"],
    );
    assert.equal(events[0].happenedAt.toISOString(), arrived);
    assert.ok(events[0].receivedAt.getTime() - events[0].happenedAt.getTime() > 30 * 60_000, "the office's own clock, not the tablet's");
    assert.equal(events[0].recordedBy.name, DRIVER_A.name);
  });
});
