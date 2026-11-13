/**
 * Phase 1 CaseLine / stock slice: attach coffin/tent/catering lines to a
 * case, and decrement inventory when a line touches a stock item.
 *
 *   npx tsx --test src/lib/db/case-line.test.ts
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

const linePurpose = {
  purpose: "add case line from stock",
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

describe("attaching lines and stock to a case", () => {
  it("records a coffin line against the case without touching stock", async () => {
    const line = await withActor(ownerA, linePurpose, (dal) =>
      dal.cases.addLine(CASE_A, {
        kind: "COFFIN",
        description: "Standard oak coffin",
        quantity: 1,
        unitPriceCents: 850000,
      }),
    );

    assert.equal(line.caseId, CASE_A);
    assert.equal(line.kind, "COFFIN");
    assert.equal(line.description, "Standard oak coffin");
    assert.equal(line.quantity.toString(), "1");
    assert.equal(line.unitPriceCents, 850000);
    assert.equal(line.stockItemId, null);

    const file = await withActor(
      ownerA,
      { purpose: "open case after adding line" },
      (dal) => dal.cases.byId(CASE_A),
    );

    assert.equal(file?.status, "IN_PROGRESS");
    assert.equal(file?.caseLines.length, 1);
    assert.equal(file?.caseLines[0].description, "Standard oak coffin");
  });

  it("decrements stock on hand when a line touches a stock item", async () => {
    const tent = await withActor(ownerA, linePurpose, (dal) =>
      dal.stockItems.create({
        name: "Marquee set A",
        kind: "TENT",
        quantityOnHand: 2,
        unit: "set",
      }),
    );

    await withActor(ownerA, linePurpose, (dal) =>
      dal.cases.addLine(CASE_A, {
        kind: "TENT",
        description: "Marquee for graveside",
        quantity: 1,
        stockItemId: tent.id,
      }),
    );

    const stock = await withActor(
      ownerA,
      { purpose: "check tent count after allocation", route: "/stock" },
      (dal) => dal.stockItems.list(),
    );

    assert.equal(stock.length, 1);
    assert.equal(stock[0].quantityOnHand.toString(), "1");

    const movements = await withActor(
      ownerA,
      { purpose: "see why the tent count changed", route: "/stock" },
      (dal) => dal.stockItems.movements(tent.id),
    );
    assert.deepEqual(
      movements.map((movement) => movement.kind).sort(),
      ["ISSUED", "OPENING"],
    );

    await assert.rejects(
      withActor(ownerA, linePurpose, async (dal) => {
        const secondCase = await dal.cases.openFromFirstCall({
          reference: "A-C-TENT-2",
          deceased: { fullName: "Second Tent Claim" },
          informant: {
            fullName: "Caller Two",
            phone: "+27820000002",
            contactConsent: true,
            marketingConsent: false,
          },
          collection: { collectFrom: "Home", deliverTo: "Parlour" },
        });
        // Claim the last set, then refuse a third claim that would go negative.
        await dal.cases.addLine(secondCase.id, {
          kind: "TENT",
          description: "Second marquee",
          quantity: 1,
          stockItemId: tent.id,
        });
        await dal.cases.addLine(CASE_A, {
          kind: "TENT",
          description: "Should not land",
          quantity: 1,
          stockItemId: tent.id,
        });
      }),
      (e: unknown) =>
        e instanceof Error && /Not enough Marquee set A on hand/.test(e.message),
    );
  });

  it("copies the catalogue price onto a case line that does not name its own", async () => {
    const coffin = await withActor(ownerA, linePurpose, (dal) =>
      dal.stockItems.create({
        name: "Oak coffin",
        kind: "COFFIN",
        quantityOnHand: 2,
        unitPriceCents: 850000,
      }),
    );
    const line = await withActor(ownerA, linePurpose, (dal) =>
      dal.cases.addLine(CASE_A, {
        kind: "COFFIN",
        description: "Oak coffin",
        quantity: 1,
        stockItemId: coffin.id,
      }),
    );
    assert.equal(line.unitPriceCents, 850000);
  });

  it("records goods received as a movement and raises the count", async () => {
    const tent = await withActor(ownerA, linePurpose, (dal) =>
      dal.stockItems.create({
        name: "Chair set",
        kind: "HARDWARE",
        quantityOnHand: 1,
        unit: "set",
      }),
    );
    await withActor(ownerA, linePurpose, (dal) => dal.stockItems.receive(tent.id, 4, "Delivery"));
    const stock = await withActor(ownerA, { purpose: "count after delivery" }, (dal) =>
      dal.stockItems.list(),
    );
    assert.equal(stock[0].quantityOnHand.toString(), "5");
    const movements = await withActor(ownerA, { purpose: "read the delivery" }, (dal) =>
      dal.stockItems.movements(tent.id),
    );
    assert.equal(movements[0].kind, "RECEIVED");
    assert.equal(movements[0].quantity.toString(), "4");
  });

  it("refuses a driver who tries to add a line or read stock", async () => {
    await assert.rejects(
      withActor(driverA, { purpose: "curiosity", route: "/stock" }, (dal) =>
        dal.stockItems.list(),
      ),
      (e: unknown) => e instanceof AccessDeniedError,
    );

    await assert.rejects(
      withActor(driverA, linePurpose, (dal) =>
        dal.cases.addLine(CASE_A, {
          kind: "HARDWARE",
          description: "Should not land",
          quantity: 1,
        }),
      ),
      AccessDeniedError,
    );
  });
});
