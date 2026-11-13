/**
 * Phase 1 mortuary slice: who is in the cold room, since when, and where
 * they go next. Occupancy is an open stay, not a flag.
 *
 *   npx tsx --test src/lib/db/mortuary.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  DRIVER_A,
  CASE_A,
  CASE_B,
  seedTwoTenants,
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

const purpose = {
  purpose: "who is in the cold room",
  route: "/mortuary",
};

const admittedAt = new Date("2026-09-25T18:00:00.000Z");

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

describe("mortuary register", () => {
  it("shows who is in the cold room, since when, and where they go next", async () => {
    const stay = await withActor(ownerA, purpose, (dal) =>
      dal.cases.admitToMortuary(CASE_A, {
        location: "Cold room",
        nextDestination: "Jane Furse cemetery",
        admittedAt,
        notes: "Shelf by the door",
      }),
    );

    assert.equal(stay.location, "Cold room");
    assert.equal(stay.nextDestination, "Jane Furse cemetery");
    assert.equal(stay.admittedAt.toISOString(), admittedAt.toISOString());
    assert.equal(stay.releasedAt, null);
    assert.equal(stay.admittedByUserId, USER_A.id);
    assert.equal(stay.notes, "Shelf by the door");

    const file = await withActor(ownerA, purpose, (dal) => dal.cases.byId(CASE_A));
    assert.equal(file?.status, "IN_PROGRESS");

    const register = await withActor(ownerA, purpose, (dal) => dal.mortuary.currentlyIn());
    assert.equal(register.length, 1);
    assert.equal(register[0].id, stay.id);
    assert.equal(register[0].case.deceased?.fullName, "Nomsa Mokoena");
    assert.equal(register[0].nextDestination, "Jane Furse cemetery");

    const updated = await withActor(ownerA, purpose, (dal) =>
      dal.cases.setMortuaryDestination(CASE_A, "St Mark's, Jane Furse"),
    );
    assert.equal(updated.nextDestination, "St Mark's, Jane Furse");

    const after = await withActor(ownerA, purpose, (dal) => dal.mortuary.currentlyIn());
    assert.equal(after[0].nextDestination, "St Mark's, Jane Furse");

    const trail = await withActor(ownerA, purpose, (dal) =>
      dal.auditTrail.forEntity("MortuaryStay", stay.id),
    );
    assert.ok(trail.some((row) => row.action === "CREATE"));
  });

  it("removes a body from the register once they have left, and keeps the stay", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.admitToMortuary(CASE_A, {
        location: "Cold room",
        nextDestination: "Family home",
        admittedAt,
      }),
    );

    const releasedAt = new Date("2026-09-26T06:00:00.000Z");
    const released = await withActor(ownerA, purpose, (dal) =>
      dal.cases.releaseFromMortuary(CASE_A, { releasedAt }),
    );
    assert.equal(released.releasedAt?.toISOString(), releasedAt.toISOString());

    const register = await withActor(ownerA, purpose, (dal) => dal.mortuary.currentlyIn());
    assert.equal(register.length, 0);

    const history = await withActor(ownerA, purpose, (dal) =>
      dal.mortuary.listForCase(CASE_A),
    );
    assert.equal(history.length, 1);
    assert.equal(history[0].releasedAt?.toISOString(), releasedAt.toISOString());

    const file = await withActor(ownerA, purpose, (dal) => dal.cases.byId(CASE_A));
    assert.equal(file?.status, "IN_PROGRESS");
    assert.equal(file?.mortuaryStays.length, 1);
  });

  it("refuses a second open stay for the same person", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.admitToMortuary(CASE_A, {
        location: "Cold room",
        nextDestination: "Cemetery",
      }),
    );

    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.admitToMortuary(CASE_A, {
          location: "Cold room, back shelf",
          nextDestination: "Cemetery",
        }),
      ),
      (error: unknown) =>
        error instanceof Error && /already in the cold room/.test(error.message),
    );
  });

  it("refuses a blank destination and a release dated before admission", async () => {
    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.admitToMortuary(CASE_A, {
          location: "Cold room",
          nextDestination: "   ",
        }),
      ),
      (error: unknown) =>
        error instanceof Error && /where they go next/.test(error.message),
    );

    await withActor(ownerA, purpose, (dal) =>
      dal.cases.admitToMortuary(CASE_A, {
        location: "Cold room",
        nextDestination: "Cemetery",
        admittedAt,
      }),
    );

    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.releaseFromMortuary(CASE_A, {
          releasedAt: new Date("2026-09-25T17:00:00.000Z"),
        }),
      ),
      (error: unknown) =>
        error instanceof Error && /before it was admitted/.test(error.message),
    );
  });

  it("does not show another parlour's cold room on this register", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.admitToMortuary(CASE_A, {
        location: "Cold room",
        nextDestination: "Cemetery",
      }),
    );

    const seenByB = await withActor(ownerB, purpose, (dal) => dal.mortuary.currentlyIn());
    assert.equal(seenByB.length, 0);

    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.admitToMortuary(CASE_B, {
          location: "Cold room",
          nextDestination: "Cemetery",
        }),
      ),
      (error: unknown) =>
        error instanceof Error && /Case not found in this parlour/.test(error.message),
    );
  });

  it("refuses a driver who tries to read or change the mortuary register", async () => {
    await assert.rejects(
      withActor(driverA, { purpose: "curiosity", route: "/mortuary" }, (dal) =>
        dal.cases.admitToMortuary(CASE_A, {
          location: "Cold room",
          nextDestination: "Cemetery",
        }),
      ),
      (error: unknown) => error instanceof AccessDeniedError,
    );

    await assert.rejects(
      withActor(driverA, { purpose: "curiosity", route: "/mortuary" }, (dal) =>
        dal.mortuary.currentlyIn(),
      ),
      AccessDeniedError,
    );

    const denied = await withActor(
      ownerA,
      { purpose: "test harness inspecting denials" },
      (dal) =>
        dal.unaudited.auditLog.findMany({
          where: { action: "ACCESS_DENIED", entity: "MortuaryStay" },
        }),
    );
    assert.ok(denied.length >= 1, "denied mortuary access left no trail");
    assert.equal(denied[0].actorEmail, DRIVER_A.email);
  });
});
