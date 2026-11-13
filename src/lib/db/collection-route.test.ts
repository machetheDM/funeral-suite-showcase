/**
 * The open collection run is an order a person sets. A driver may change it.
 *
 *   npx tsx --test src/lib/db/collection-route.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  TENANT_A,
  USER_A,
  DRIVER_A,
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
const purpose = { purpose: "order today's collections", route: "/collections" };

async function openCase(reference: string, from: string) {
  return withActor(ownerA, purpose, (dal) =>
    dal.cases.openFromFirstCall({
      reference,
      deceased: { fullName: reference },
      informant: {
        fullName: "Caller",
        phone: "0820000001",
        contactConsent: true,
        marketingConsent: false,
      },
      collection: { collectFrom: from, deliverTo: "Parlour" },
    }),
  );
}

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

describe("the collection run", () => {
  it("lets a driver put the second stop first", async () => {
    const first = await openCase("A-RUN-1", "Hospital");
    const second = await openCase("A-RUN-2", "Home");
    const firstJob = first.collectionJobs[0].id;
    const secondJob = second.collectionJobs[0].id;

    await withActor(driverA, purpose, (dal) => dal.collectionJobs.setRoute([secondJob, firstJob]));
    const run = await withActor(driverA, purpose, (dal) => dal.collectionJobs.openRun());
    assert.deepEqual(
      run.map((job) => job.id),
      [secondJob, firstJob],
    );
    assert.equal(run[0].routeOrder, 1);
    assert.equal(run[1].routeOrder, 2);
  });

  it("leaves a finished collection off the run", async () => {
    const opened = await openCase("A-RUN-3", "Clinic");
    const jobId = opened.collectionJobs[0].id;
    await withActor(ownerA, purpose, async (dal) => {
      await dal.unaudited.collectionJob.update({
        where: { id: jobId },
        data: { status: "DONE" },
      });
    });
    const run = await withActor(ownerA, purpose, (dal) => dal.collectionJobs.openRun());
    assert.equal(run.some((job) => job.id === jobId), false);
  });
});
