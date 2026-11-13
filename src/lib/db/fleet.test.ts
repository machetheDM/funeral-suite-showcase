/**
 * Phase 1 named staff and vehicles: a Saturday service can clash on a person
 * or a hearse, not only on a venue, inside the Johannesburg day window.
 *
 *   npx tsx --test src/lib/db/fleet.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import type { Dal } from "./dal";
import { disconnect } from "./client";
import { clashesOnDay } from "@/lib/fleet-clash";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  DRIVER_A,
  CASE_A,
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

const purpose = { purpose: "Saturday fleet booking", route: "/schedule" };

// 01:00 Saturday Johannesburg is 23:00 Friday UTC.
const earlySaturday = new Date(Date.UTC(2026, 8, 25, 23, 0, 0));
// 14:00 Saturday Johannesburg is 12:00 Saturday UTC.
const afternoonSaturday = new Date(Date.UTC(2026, 8, 26, 12, 0, 0));
// 00:30 Sunday Johannesburg is 22:30 Saturday UTC.
const earlySunday = new Date(Date.UTC(2026, 8, 26, 22, 30, 0));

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

async function openCase(dal: Dal, reference: string, fullName: string) {
  return dal.cases.openFromFirstCall({
    reference,
    deceased: { fullName },
    informant: {
      fullName: "Caller",
      phone: "+27820000099",
      contactConsent: true,
      marketingConsent: false,
    },
    collection: { collectFrom: "Home", deliverTo: "Parlour" },
  });
}

describe("naming a person and a vehicle on a service", () => {
  it("records the named person and vehicle against the service", async () => {
    const booked = await withActor(ownerA, purpose, async (dal) => {
      const person = await dal.staff.create({ name: "Lerato Mashego" });
      const hearse = await dal.vehicles.create({ name: "Hearse 1", kind: "HEARSE" });
      const event = await dal.cases.scheduleService(CASE_A, {
        startsAt: afternoonSaturday,
        venue: "St Mark's, Marble Hall",
        staffId: person.id,
        vehicleId: hearse.id,
      });
      return { person, hearse, event };
    });

    assert.equal(booked.event.staffId, booked.person.id);
    assert.equal(booked.event.vehicleId, booked.hearse.id);

    const day = await withActor(ownerA, purpose, (dal) => dal.serviceEvents.forDay("2026-09-26"));
    assert.equal(day.length, 1);
    assert.equal(day[0].assignedStaff?.name, "Lerato Mashego");
    assert.equal(day[0].assignedVehicle?.name, "Hearse 1");
    assert.equal(day[0].assignedVehicle?.kind, "HEARSE");
  });

  it("shows a hearse booked at 01:00 Johannesburg and again later the same Saturday, and not on Friday", async () => {
    const hearseId = await withActor(ownerA, purpose, async (dal) => {
      const hearse = await dal.vehicles.create({ name: "Hearse 1", kind: "HEARSE" });
      const later = await openCase(dal, "A-C-SAT-HEARSE", "Second Saturday");
      await dal.cases.scheduleService(CASE_A, {
        startsAt: earlySaturday,
        venue: "Early vigil",
        vehicleId: hearse.id,
      });
      await dal.cases.scheduleService(later.id, {
        startsAt: afternoonSaturday,
        venue: "Afternoon service",
        vehicleId: hearse.id,
      });
      await dal.cases.scheduleService(CASE_A, {
        startsAt: earlySunday,
        venue: "Sunday dawn",
        vehicleId: hearse.id,
      });
      return hearse.id;
    });

    const saturday = await withActor(ownerA, purpose, (dal) =>
      dal.serviceEvents.forDay("2026-09-26"),
    );
    const friday = await withActor(ownerA, purpose, (dal) => dal.serviceEvents.forDay("2026-09-25"));
    const sunday = await withActor(ownerA, purpose, (dal) => dal.serviceEvents.forDay("2026-09-27"));

    assert.deepEqual(
      saturday.map((event) => event.venue),
      ["Early vigil", "Afternoon service"],
    );
    assert.deepEqual(friday.map((event) => event.venue), []);
    assert.deepEqual(sunday.map((event) => event.venue), ["Sunday dawn"]);

    const saturdayClash = clashesOnDay(saturday);
    assert.equal(saturdayClash.vehicleIds.has(hearseId), true);
    assert.equal(clashesOnDay(sunday).vehicleIds.has(hearseId), false);
    assert.equal(saturday.filter((event) => event.vehicleId === hearseId).length, 2);
  });

  it("shows two Saturday services that share a named person even when the venues differ", async () => {
    const personId = await withActor(ownerA, purpose, async (dal) => {
      const person = await dal.staff.create({ name: "Lerato Mashego" });
      const later = await openCase(dal, "A-C-SAT-PERSON", "Second family");
      await dal.cases.scheduleService(CASE_A, {
        startsAt: earlySaturday,
        venue: "Church A",
        staffId: person.id,
      });
      await dal.cases.scheduleService(later.id, {
        startsAt: afternoonSaturday,
        venue: "Church B",
        staffId: person.id,
      });
      return person.id;
    });

    const saturday = await withActor(ownerA, purpose, (dal) =>
      dal.serviceEvents.forDay("2026-09-26"),
    );
    const clashes = clashesOnDay(saturday);
    assert.equal(clashes.venues.size, 0);
    assert.equal(clashes.staffIds.has(personId), true);
    assert.equal(saturday.length, 2);
  });

  it("refuses a second vehicle with the same name", async () => {
    await assert.rejects(
      withActor(ownerA, purpose, async (dal) => {
        await dal.vehicles.create({ name: "Hearse 1", kind: "HEARSE" });
        await dal.vehicles.create({ name: "hearse 1", kind: "VAN" });
      }),
      /already in the fleet/,
    );
  });

  it("refuses to name another parlour's person or vehicle on this parlour's service", async () => {
    const foreign = await withActor(ownerB, purpose, async (dal) => {
      const person = await dal.staff.create({ name: "Kagiso Radebe" });
      const hearse = await dal.vehicles.create({ name: "Hearse B", kind: "HEARSE" });
      return { personId: person.id, vehicleId: hearse.id };
    });

    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.scheduleService(CASE_A, {
          startsAt: afternoonSaturday,
          venue: "Should not attach",
          staffId: foreign.personId,
        }),
      ),
      /not on this parlour's roster/,
    );

    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.scheduleService(CASE_A, {
          startsAt: afternoonSaturday,
          venue: "Should not attach",
          vehicleId: foreign.vehicleId,
        }),
      ),
      /not in this parlour's fleet/,
    );

    const day = await withActor(ownerA, purpose, (dal) => dal.serviceEvents.forDay("2026-09-26"));
    assert.equal(day.length, 0);
  });

  it("refuses a driver who tries to add a person, add a vehicle, or read the roster", async () => {
    await assert.rejects(
      withActor(driverA, purpose, (dal) => dal.staff.list()),
      (error: unknown) => error instanceof AccessDeniedError,
    );
    await assert.rejects(
      withActor(driverA, purpose, (dal) => dal.staff.create({ name: "Should not land" })),
      AccessDeniedError,
    );
    await assert.rejects(
      withActor(driverA, purpose, (dal) => dal.vehicles.list()),
      AccessDeniedError,
    );
    await assert.rejects(
      withActor(driverA, purpose, (dal) =>
        dal.vehicles.create({ name: "Should not land", kind: "HEARSE" }),
      ),
      AccessDeniedError,
    );
  });
});
