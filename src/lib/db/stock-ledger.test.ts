/**
 * Stock on hand is derived from its movements, and the database is what
 * derives it (migration 20261022110000). The application writes a movement;
 * the count follows, and cannot be written any other way.
 *
 *   npx tsx --test src/lib/db/stock-ledger.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  CASE_A,
  appPool,
  asTenant,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const context = { purpose: "stock ledger test", route: "/stock" };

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

async function tent(quantityOnHand: number) {
  return withActor(ownerA, context, (dal) =>
    dal.stockItems.create({ name: "Marquee set", kind: "TENT", quantityOnHand, unit: "set" }),
  );
}

async function onHand(id: string): Promise<string> {
  const rows = await withActor(ownerA, context, (dal) => dal.stockItems.list());
  const row = rows.find((item) => item.id === id);
  assert.ok(row, "the item is on the list");
  return row.quantityOnHand.toString();
}

/** What the ledger adds up to, read as app_user straight from the rows. */
async function ledgerTotal(id: string): Promise<string> {
  const { rows } = await asTenant(app, TENANT_A.id, (q) =>
    q(
      `SELECT COALESCE(sum(CASE WHEN "kind" = 'ISSUED' THEN -"quantity" ELSE "quantity" END), 0)::text AS total
       FROM "StockMovement" WHERE "stockItemId" = $1`,
      [id],
    ),
  );
  return String(rows[0].total);
}

function sameNumber(a: string, b: string) {
  assert.equal(Number(a), Number(b), `${a} and ${b} are the same count`);
}

describe("stock on hand comes from its movements", () => {
  it("starts an item at its opening movement, and the count and the ledger agree", async () => {
    const item = await tent(3);
    assert.equal(item.quantityOnHand.toString(), "3");
    sameNumber(await ledgerTotal(item.id), "3");
  });

  it("raises the count with goods received, and lowers it with a line drawn from it", async () => {
    const item = await tent(1);
    await withActor(ownerA, context, (dal) => dal.stockItems.receive(item.id, 2, "From the supplier"));
    await withActor(ownerA, context, (dal) =>
      dal.cases.addLine(CASE_A, { kind: "TENT", description: "Marquee", quantity: 2, stockItemId: item.id }),
    );
    assert.equal(await onHand(item.id), "1");
    sameNumber(await ledgerTotal(item.id), "1");
  });

  it("refuses a new item that arrives with a count already written on it", async () => {
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "StockItem" ("id", "tenantId", "name", "kind", "quantityOnHand")
           VALUES (gen_random_uuid(), $1, 'Chairs', 'HARDWARE', 50)`,
          [TENANT_A.id],
        ),
      ),
      /A stock item starts at nothing/,
    );
  });

  it("refuses the count being typed over by the application", async () => {
    const item = await tent(2);
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(`UPDATE "StockItem" SET "quantityOnHand" = 9 WHERE "id" = $1`, [item.id]),
      ),
      /moves only with a stock movement/,
    );
    assert.equal(await onHand(item.id), "2");
  });

  it("still lets the application change what an item is called or costs", async () => {
    const item = await tent(2);
    await asTenant(app, TENANT_A.id, (q) =>
      q(`UPDATE "StockItem" SET "unitPriceCents" = 250000, "notes" = 'Green' WHERE "id" = $1`, [item.id]),
    );
    assert.equal(await onHand(item.id), "2");
  });

  it("refuses the application rewriting or removing a movement", async () => {
    const item = await tent(2);
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(`UPDATE "StockMovement" SET "quantity" = 20 WHERE "stockItemId" = $1`, [item.id]),
      ),
      /permission denied/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`DELETE FROM "StockMovement" WHERE "stockItemId" = $1`, [item.id])),
      /permission denied/,
    );
  });

  it("refuses a movement that would take more than is on hand, even when written directly", async () => {
    const item = await tent(1);
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "StockMovement" ("id", "tenantId", "stockItemId", "kind", "quantity")
           VALUES (gen_random_uuid(), $1, $2, 'ISSUED', 2)`,
          [TENANT_A.id, item.id],
        ),
      ),
      /Not enough Marquee set on hand/,
    );
    assert.equal(await onHand(item.id), "1");
  });

  it("refuses a movement in one parlour that names another parlour's item", async () => {
    const item = await tent(1);
    await assert.rejects(
      asTenant(app, TENANT_B.id, (q) =>
        q(
          `INSERT INTO "StockMovement" ("id", "tenantId", "stockItemId", "kind", "quantity")
           VALUES (gen_random_uuid(), $1, $2, 'RECEIVED', 5)`,
          [TENANT_B.id, item.id],
        ),
      ),
    );
    assert.equal(await onHand(item.id), "1");
  });

  it("gives the last tent to one of two funerals drawing it at once, and tells the other in words", async () => {
    const item = await tent(1);
    const draw = () =>
      withActor(ownerA, context, (dal) =>
        dal.cases.addLine(CASE_A, { kind: "TENT", description: "Marquee", quantity: 1, stockItemId: item.id }),
      );
    const results = await Promise.allSettled([draw(), draw()]);
    const taken = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(taken.length, 1, "one funeral has the tent");
    assert.equal(refused.length, 1, "the other is refused");
    assert.match(String(refused[0].reason?.message), /^Not enough Marquee set on hand \(/);
    assert.equal(await onHand(item.id), "0");
    sameNumber(await ledgerTotal(item.id), "0");
  });
});
