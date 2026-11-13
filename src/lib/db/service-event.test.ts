/**
 * Phase 1 ServiceEvent slice: schedule a service on a case, and list a day
 * so Saturday pile-ups are visible before they clash.
 *
 *   npx tsx --test src/lib/db/service-event.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  TENANT_A,
  USER_A,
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

const driverA: Actor = {
  userId: DRIVER_A.id,
  tenantId: TENANT_A.id,
  email: DRIVER_A.email,
  role: "DRIVER",
};

const schedulePurpose = {
  purpose: "schedule Saturday service",
  route: "/cases",
};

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

describe("scheduling a service on a case", () => {
  it("records venue, cemetery and start time against the case", async () => {
    const startsAt = new Date(Date.UTC(2026, 8, 26, 8, 0, 0));

    const event = await withActor(ownerA, schedulePurpose, (dal) =>
      dal.cases.scheduleService(CASE_A, {
        startsAt,
        venue: "St Mark's, Marble Hall",
        cemetery: "Marble Hall cemetery",
        staffNotes: "Lerato + two ushers",
        vehicleNotes: "Hearse 1",
      }),
    );

    assert.equal(event.caseId, CASE_A);
    assert.equal(event.venue, "St Mark's, Marble Hall");
    assert.equal(event.cemetery, "Marble Hall cemetery");
    assert.equal(event.startsAt.toISOString(), startsAt.toISOString());

    const file = await withActor(
      ownerA,
      { purpose: "open case after scheduling" },
      (dal) => dal.cases.byId(CASE_A),
    );

    assert.equal(file?.status, "IN_PROGRESS");
    assert.equal(file?.serviceEvents.length, 1);
    assert.equal(file?.serviceEvents[0].venue, "St Mark's, Marble Hall");
  });

  it("lists every service that starts on the same calendar day", async () => {
    const saturday = new Date(Date.UTC(2026, 8, 26, 8, 0, 0));
    const laterSameDay = new Date(Date.UTC(2026, 8, 26, 11, 0, 0));
    const sunday = new Date(Date.UTC(2026, 8, 27, 9, 0, 0));

    await withActor(ownerA, schedulePurpose, async (dal) => {
      await dal.cases.scheduleService(CASE_A, {
        startsAt: saturday,
        venue: "Church A",
      });
      const secondCase = await dal.cases.openFromFirstCall({
        reference: "A-C-SAT-2",
        deceased: { fullName: "Second Saturday" },
        informant: {
          fullName: "Caller Two",
          phone: "+27820000002",
          contactConsent: true,
          marketingConsent: false,
        },
        collection: { collectFrom: "Home", deliverTo: "Parlour" },
      });
      await dal.cases.scheduleService(secondCase.id, {
        startsAt: laterSameDay,
        venue: "Church A",
      });
      await dal.cases.scheduleService(CASE_A, {
        startsAt: sunday,
        venue: "Church B",
      });
    });

    const day = await withActor(
      ownerA,
      { purpose: "Saturday clash review", route: "/schedule" },
      (dal) => dal.serviceEvents.forDay("2026-09-26"),
    );

    assert.equal(day.length, 2);
    assert.equal(day[0].venue, "Church A");
    assert.equal(day[1].venue, "Church A");
    // Same venue on the same day is the clash staff need to see before
    // committing a third funeral (PLAN.md beat 04:00).
    assert.equal(day[0].venue, day[1].venue);
  });

  it("files a service at 01:00 Johannesburg time under that Johannesburg day, not the UTC day before", async () => {
    // 01:00 on Saturday in Johannesburg is 23:00 on Friday in UTC.
    const earlySaturday = new Date(Date.UTC(2026, 8, 25, 23, 0, 0));
    // 23:30 on Saturday in Johannesburg is still Saturday in UTC too.
    const lateSaturday = new Date(Date.UTC(2026, 8, 26, 21, 30, 0));
    // 00:30 on Sunday in Johannesburg is 22:30 on Saturday in UTC.
    const earlySunday = new Date(Date.UTC(2026, 8, 26, 22, 30, 0));

    await withActor(ownerA, schedulePurpose, async (dal) => {
      await dal.cases.scheduleService(CASE_A, { startsAt: earlySaturday, venue: "Early vigil" });
      await dal.cases.scheduleService(CASE_A, { startsAt: lateSaturday, venue: "Night vigil" });
      await dal.cases.scheduleService(CASE_A, { startsAt: earlySunday, venue: "Sunday dawn" });
    });

    const listed = (day: string) =>
      withActor(ownerA, { purpose: "Saturday clash review", route: "/schedule" }, (dal) =>
        dal.serviceEvents.forDay(day),
      );

    assert.deepEqual(
      (await listed("2026-09-26")).map((event) => event.venue),
      ["Early vigil", "Night vigil"],
    );
    assert.deepEqual((await listed("2026-09-25")).map((event) => event.venue), []);
    assert.deepEqual(
      (await listed("2026-09-27")).map((event) => event.venue),
      ["Sunday dawn"],
    );
  });

  it("refuses a day that is not written as YYYY-MM-DD", async () => {
    await assert.rejects(
      withActor(ownerA, { purpose: "Saturday clash review" }, (dal) =>
        dal.serviceEvents.forDay("26/09/2026"),
      ),
      /YYYY-MM-DD/,
    );
  });

  it("refuses a driver who tries to schedule or read the day list", async () => {
    await assert.rejects(
      withActor(driverA, { purpose: "curiosity", route: "/schedule" }, (dal) =>
        dal.serviceEvents.forDay("2026-09-26"),
      ),
      (e: unknown) => e instanceof AccessDeniedError,
    );

    await assert.rejects(
      withActor(driverA, schedulePurpose, (dal) =>
        dal.cases.scheduleService(CASE_A, {
          startsAt: new Date(Date.UTC(2026, 8, 26, 8, 0, 0)),
          venue: "Should not land",
        }),
      ),
      AccessDeniedError,
    );
  });
});
