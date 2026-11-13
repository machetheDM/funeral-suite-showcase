/**
 * Into and out of the cold room from the tablet (migration
 * 20261024150000), against the real database: an admission or a release
 * sent twice is stored once, one person is never in the room twice, a
 * release never writes over another, a stay that has ended is not changed,
 * and only those who keep the register carry it.
 *
 *   npx tsx --test src/lib/db/cold-room-taps.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  CASE_A,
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
} from "./test-support";
import { FIELD_REFUSALS, type ColdRoomAdmitInput, type ColdRoomReleaseInput } from "@/lib/field/run";

const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const driver: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const context = { purpose: "test: the cold room from the tablet", route: "/field/sync" };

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

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function admitting(overrides: Partial<ColdRoomAdmitInput> = {}): ColdRoomAdmitInput {
  return {
    id: randomUUID(),
    kind: "ADMITTED",
    caseId: CASE_A,
    location: "Cold room",
    nextDestination: "St Mark's, Jane Furse",
    happenedAt: minutesAgo(30),
    ...overrides,
  };
}

function releasing(stayId: string, overrides: Partial<ColdRoomReleaseInput> = {}): ColdRoomReleaseInput {
  return { id: randomUUID(), kind: "RELEASED", stayId, happenedAt: minutesAgo(5), ...overrides };
}

const admit = (tap: ColdRoomAdmitInput, as: Actor = owner) =>
  withActor(as, context, (dal) => dal.mortuary.admitFromField(tap));
const release = (tap: ColdRoomReleaseInput, as: Actor = owner) =>
  withActor(as, context, (dal) => dal.mortuary.releaseFromField(tap));

async function staysOn(caseId: string) {
  const { rows } = await asOperator(TENANT_A.id, (q) =>
    q(
      `SELECT "id", "releasedAt", "releasedByUserId", "releaseTapId", "admittedByUserId"
       FROM "MortuaryStay" WHERE "caseId" = $1 ORDER BY "admittedAt"`,
      [caseId],
    ),
  );
  return rows;
}

describe("into the cold room from the tablet", () => {
  it("is one stay however many times the tablet sends it, in that person's name", async () => {
    const tap = admitting();
    assert.equal(await admit(tap), "stored");
    assert.equal(await admit(tap), "already");
    const stays = await staysOn(CASE_A);
    assert.equal(stays.length, 1);
    assert.equal(stays[0].id, tap.id, "the tablet's id is the stay's");
    assert.equal(stays[0].admittedByUserId, USER_A.id);
    const { rows } = await asOperator(TENANT_A.id, (q) => q(`SELECT "status" FROM "Case" WHERE "id" = $1`, [CASE_A]));
    assert.equal(rows[0].status, "IN_PROGRESS");
  });

  it("is one stay when two copies arrive at the same moment", async () => {
    const tap = admitting();
    const results = await Promise.all([admit(tap), admit(tap)]);
    assert.deepEqual([...results].sort(), ["already", "stored"]);
    assert.equal((await staysOn(CASE_A)).length, 1);
  });

  it("refuses somebody already in the room, whoever admitted them", async () => {
    await admit(admitting());
    await assert.rejects(admit(admitting()), { message: FIELD_REFUSALS.alreadyIn });
    await assert.rejects(
      withActor(owner, context, (dal) =>
        dal.cases.admitToMortuary(CASE_A, { location: "Cold room", nextDestination: "Home" }),
      ),
      { message: "This person is already in the cold room." },
    );
    assert.equal((await staysOn(CASE_A)).length, 1);
  });

  it("refuses an id already used for somebody else", async () => {
    const tap = admitting();
    await admit(tap);
    await assert.rejects(admit(tap, { ...owner, userId: DRIVER_A.id, role: "STAFF" }), {
      message: FIELD_REFUSALS.notStored,
    });
  });

  it("is refused to a driver, who does not keep the register", async () => {
    await assert.rejects(admit(admitting(), driver), AccessDeniedError);
    assert.equal((await staysOn(CASE_A)).length, 0);
  });

  it("refuses a closed case, a clock ahead, and a tap too old to trust", async () => {
    await assert.rejects(admit(admitting({ happenedAt: new Date(Date.now() + 10 * 60_000).toISOString() })), {
      message: FIELD_REFUSALS.clockAhead,
    });
    await assert.rejects(admit(admitting({ happenedAt: minutesAgo(15 * 24 * 60) })), {
      message: FIELD_REFUSALS.tooOld,
    });
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Case" SET "status" = 'CLOSED', "closedAt" = now(), "closedByUserId" = $2 WHERE "id" = $1`, [
        CASE_A,
        USER_A.id,
      ]),
    );
    await assert.rejects(admit(admitting()), { message: FIELD_REFUSALS.caseClosed });
  });

  it("cannot name another parlour's case", async () => {
    await assert.rejects(admit(admitting(), ownerB), { message: FIELD_REFUSALS.noCase });
  });
});

describe("out of the cold room from the tablet", () => {
  it("is one release however many times it is sent, kept with who made it", async () => {
    const stay = admitting();
    await admit(stay);
    const tap = releasing(stay.id);
    assert.equal(await release(tap), "stored");
    assert.equal(await release(tap), "already");
    const [row] = await staysOn(CASE_A);
    assert.equal(row.releaseTapId, tap.id);
    assert.equal(row.releasedByUserId, USER_A.id);
    assert.equal(new Date(row.releasedAt as string).toISOString(), tap.happenedAt);
  });

  it("is one release when two copies arrive at the same moment", async () => {
    const stay = admitting();
    await admit(stay);
    const tap = releasing(stay.id);
    const results = await Promise.all([release(tap), release(tap)]);
    assert.deepEqual([...results].sort(), ["already", "stored"]);
  });

  it("does not write over a release somebody else recorded", async () => {
    const stay = admitting();
    await admit(stay);
    const first = releasing(stay.id, { happenedAt: minutesAgo(10) });
    await release(first);
    await assert.rejects(release(releasing(stay.id)), { message: FIELD_REFUSALS.alreadyLeft });
    await assert.rejects(
      withActor(owner, context, (dal) => dal.cases.releaseFromMortuary(CASE_A)),
      { message: "This person is not in the cold room." },
    );
    const [row] = await staysOn(CASE_A);
    assert.equal(row.releaseTapId, first.id);
  });

  it("refuses leaving before arriving, a driver, and another parlour's stay", async () => {
    const stay = admitting({ happenedAt: minutesAgo(30) });
    await admit(stay);
    await assert.rejects(release(releasing(stay.id, { happenedAt: minutesAgo(60) })), {
      message: FIELD_REFUSALS.leftBeforeAdmitted,
    });
    await assert.rejects(release(releasing(stay.id), driver), AccessDeniedError);
    await assert.rejects(release(releasing(stay.id), ownerB), { message: FIELD_REFUSALS.noStay });
    assert.equal((await staysOn(CASE_A))[0].releasedAt, null);
  });

  it("names who released it from the office too", async () => {
    await withActor(owner, context, (dal) =>
      dal.cases.admitToMortuary(CASE_A, { location: "Cold room", nextDestination: "Home", admittedAt: new Date(minutesAgo(60)) }),
    );
    await withActor(owner, context, (dal) => dal.cases.releaseFromMortuary(CASE_A));
    assert.equal((await staysOn(CASE_A))[0].releasedByUserId, USER_A.id);
  });
});

describe("the database keeps the register", () => {
  it("does not change a stay that has ended, or let the application delete one", async () => {
    const stay = admitting();
    await admit(stay);
    await release(releasing(stay.id));
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`UPDATE "MortuaryStay" SET "location" = 'Shelf 9' WHERE "id" = $1`, [stay.id])),
      /A stay that has ended is not changed/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`UPDATE "MortuaryStay" SET "releasedAt" = NULL WHERE "id" = $1`, [stay.id])),
      /A stay that has ended is not changed/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`DELETE FROM "MortuaryStay" WHERE "id" = $1`, [stay.id])),
      /permission denied/,
    );
  });

  it("refuses a release that names nobody, a release in the future, and who released before the release", async () => {
    const stay = admitting();
    await admit(stay);
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`UPDATE "MortuaryStay" SET "releasedAt" = now() WHERE "id" = $1`, [stay.id])),
      /A release names the person who recorded it/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(`UPDATE "MortuaryStay" SET "releasedAt" = now() + interval '1 day', "releasedByUserId" = $2 WHERE "id" = $1`, [
          stay.id,
          USER_A.id,
        ]),
      ),
      /A release cannot be in the future/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(`UPDATE "MortuaryStay" SET "releasedByUserId" = $2 WHERE "id" = $1`, [stay.id, USER_A.id]),
      ),
      /recorded with the release, not before it/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(`UPDATE "MortuaryStay" SET "admittedAt" = "admittedAt" - interval '1 day' WHERE "id" = $1`, [stay.id]),
      ),
      /stays as it was recorded/,
    );
    // Where they go next can still change while they are in.
    await asTenant(app, TENANT_A.id, (q) =>
      q(`UPDATE "MortuaryStay" SET "nextDestination" = 'Home' WHERE "id" = $1`, [stay.id]),
    );
  });
});

describe("the cold room the tablet carries", () => {
  it("is carried by those who keep the register: who is in, and who left today", async () => {
    const inside = admitting();
    await admit(inside);
    const run = await withActor(owner, context, (dal) => dal.collectionJobs.fieldRun());
    assert.deepEqual(
      run.coldRoom?.stays.map((stay) => [stay.id, stay.releasedAt]),
      [[inside.id, null]],
    );
    await release(releasing(inside.id));
    const after = await withActor(owner, context, (dal) => dal.collectionJobs.fieldRun());
    assert.equal(after.coldRoom?.stays.length, 1, "left today, still in sight");
    assert.notEqual(after.coldRoom?.stays[0].releasedAt, null);
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT 1 FROM "AuditLog" WHERE "entity" = 'MortuaryStay' AND "action" = 'READ' AND "meta"->>'field' = 'true'`),
    );
    assert.equal(rows.length, 2, "each read of the register is on the record");
  });

  it("is not carried by a driver", async () => {
    await admit(admitting());
    const run = await withActor(driver, context, (dal) => dal.collectionJobs.fieldRun());
    assert.equal(run.coldRoom, null);
  });
});
