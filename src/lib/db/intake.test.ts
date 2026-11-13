/**
 * An intake draft does not become a case until a person confirms the names.
 *
 *   npx tsx --test src/lib/db/intake.test.ts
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
const purpose = { purpose: "turn a message into a case", route: "/intake" };

const message = "Please collect my father from Jane Furse. Call 0820000000.";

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

describe("intake drafts", () => {
  it("keeps the raw message off the deceased name until a person types the name", async () => {
    const draft = await withActor(ownerA, purpose, (dal) =>
      dal.intakeDrafts.create({ source: "WHATSAPP", rawText: message }),
    );
    const opened = await withActor(ownerA, purpose, async (dal) => {
      const caseFile = await dal.cases.openFromFirstCall({
        deceased: { fullName: "Petrus Mahlangu" },
        informant: {
          fullName: "Lerato Mahlangu",
          phone: "0820000000",
          contactConsent: true,
          marketingConsent: false,
        },
        collection: { collectFrom: "Jane Furse", deliverTo: "Parlour" },
        firstCallNotes: message,
      });
      await dal.intakeDrafts.markAccepted(draft.id, caseFile.id);
      return caseFile;
    });
    assert.equal(opened.deceased?.fullName, "Petrus Mahlangu");
    assert.notEqual(opened.deceased?.fullName, message);
    assert.equal(opened.firstCallNotes, message);

    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.intakeDrafts.markAccepted(draft.id, opened.id)),
      /no longer open/,
    );
  });

  it("refuses a driver and hides the draft from the other parlour", async () => {
    const draft = await withActor(ownerA, purpose, (dal) =>
      dal.intakeDrafts.create({ source: "NOTE", rawText: "Call back tonight." }),
    );
    await assert.rejects(
      () => withActor(driverA, { purpose: "curiosity", route: "/intake" }, (dal) => dal.intakeDrafts.listOpen()),
      AccessDeniedError,
    );
    const seen = await withActor(ownerB, purpose, (dal) => dal.intakeDrafts.listOpen());
    assert.equal(seen.some((row) => row.id === draft.id), false);
  });
});
