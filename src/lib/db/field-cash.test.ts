/**
 * Cash collected at members' doors, and the office counting it in, through
 * the data layer and the database's own guards, with two parlours.
 *
 *   npx tsx --test src/lib/db/field-cash.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { parlourDayOf } from "@/lib/parlour-time";
import {
  MEMBER_A,
  MEMBER_B,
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

const COLLECTOR_A = { id: "1111c011-1111-4111-8111-111111111111", email: "collector@test-parlour-a.invalid", name: "Mpho Sebola" };
const MANAGER_A = { id: "1111a0a0-1111-4111-8111-111111111111", email: "manager@test-parlour-a.invalid", name: "Rendani Netshidzivhe" };

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const collectorA: Actor = { userId: COLLECTOR_A.id, tenantId: TENANT_A.id, email: COLLECTOR_A.email, role: "STAFF" };
const managerA: Actor = { userId: MANAGER_A.id, tenantId: TENANT_A.id, email: MANAGER_A.email, role: "ADMIN" };

const purpose = { purpose: "test cash collected at the door", route: "/collect" };
const PERIOD = parlourDayOf(new Date()).slice(0, 7);
const atDoor = (amountCents: number) =>
  ({ kind: "RECEIVED", method: "CASH", period: PERIOD, amountCents, inField: true }) as const;

let app: Pool;

async function seedPeople() {
  await asOperator(TENANT_A.id, async (q) => {
    for (const [person, role] of [
      [COLLECTOR_A, "STAFF"],
      [MANAGER_A, "ADMIN"],
    ] as const) {
      await q(`INSERT INTO "User" ("id", "tenantId", "email", "name", "role") VALUES ($1, $2, $3, $4, $5)`, [
        person.id,
        TENANT_A.id,
        person.email,
        person.name,
        role,
      ]);
    }
  });
}

async function collect(actor: Actor, memberId: string, amountCents: number) {
  return withActor(actor, purpose, (dal) => dal.members.recordPremium(memberId, atDoor(amountCents)));
}

before(() => {
  app = appPool();
});

beforeEach(async () => {
  await seedTwoTenants();
  await seedPeople();
});

after(async () => {
  await app.end();
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("a premium collected at a door", () => {
  it("is given the parlour's next receipt number, and each parlour counts its own", async () => {
    const first = await collect(collectorA, MEMBER_A, 15_000);
    const second = await collect(collectorA, MEMBER_A, 15_000);
    const other = await withActor(ownerB, purpose, (dal) =>
      dal.members.recordPremium(MEMBER_B, { kind: "RECEIVED", method: "EFT", period: PERIOD, amountCents: 9_000 }),
    );
    assert.equal(first.receiptNo, 1);
    assert.equal(second.receiptNo, 2);
    assert.equal(other.receiptNo, 1, "parlour B's first receipt is its own number 1");
    assert.equal(first.collectedInField, true);
    assert.equal(other.collectedInField, false);
  });

  it("is cash received, never a refund or a card payment", async () => {
    await assert.rejects(
      withActor(collectorA, purpose, (dal) =>
        dal.members.recordPremium(MEMBER_A, { ...atDoor(15_000), method: "EFT" }),
      ),
      /cash received/,
    );
  });

  it("shows the member a receipt with the number, the month, the amount and who took it", async () => {
    const row = await collect(collectorA, MEMBER_A, 15_000);
    const receipt = await withActor(collectorA, purpose, (dal) => dal.fieldCash.receipt(row.id));
    assert.ok(receipt);
    assert.equal(receipt.receiptNo, 1);
    assert.equal(receipt.amountCents, 15_000);
    assert.equal(receipt.period, PERIOD);
    assert.equal(receipt.collectorName, COLLECTOR_A.name);
    assert.equal(receipt.inField, true);
    assert.equal(receipt.handedIn, false);
  });

  it("stays on the collector's own list until it is counted in", async () => {
    await collect(collectorA, MEMBER_A, 15_000);
    await collect(collectorA, MEMBER_A, 5_000);
    const mine = await withActor(collectorA, purpose, (dal) => dal.fieldCash.myUncounted());
    assert.equal(mine.lines.length, 2);
    assert.equal(mine.totalCents, 20_000);
    const managers = await withActor(managerA, purpose, (dal) => dal.fieldCash.myUncounted());
    assert.equal(managers.lines.length, 0, "the manager collected nothing");
  });

  it("finds the member at the door by membership number and suggests this month", async () => {
    await asOperator(TENANT_A.id, (q) => q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000 WHERE "id" = $1`, [MEMBER_A]));
    const found = await withActor(collectorA, purpose, (dal) => dal.fieldCash.findAtDoor("a-0001"));
    assert.equal(found.length, 1);
    assert.equal(found[0].suggestion?.period, PERIOD);
    assert.equal(found[0].suggestion?.amountCents, 15_000);
    const none = await withActor(collectorA, purpose, (dal) => dal.fieldCash.findAtDoor("B-0001"));
    assert.deepEqual(none, [], "parlour B's member is not found from parlour A");
  });
});

describe("counting a collector's cash in", () => {
  async function waitingIds() {
    const groups = await withActor(managerA, purpose, (dal) => dal.fieldCash.waiting());
    return groups.find((group) => group.collectorUserId === COLLECTOR_A.id)?.lines.map((line) => line.premiumEventId) ?? [];
  }

  it("records who counted, what the receipts add up to and what was in hand", async () => {
    await collect(collectorA, MEMBER_A, 15_000);
    await collect(collectorA, MEMBER_A, 5_000);
    const premiumIds = await waitingIds();
    const { handInId } = await withActor(managerA, purpose, (dal) =>
      dal.fieldCash.countIn({ collectorUserId: COLLECTOR_A.id, premiumIds, countedCents: 20_000, note: null }),
    );
    const [handIn] = await withActor(managerA, purpose, (dal) => dal.fieldCash.recentHandIns());
    assert.equal(handIn.id, handInId);
    assert.equal(handIn.expectedCents, 20_000);
    assert.equal(handIn.countedCents, 20_000);
    assert.equal(handIn.premiumCount, 2);
    assert.equal(handIn.confirmedByName, MANAGER_A.name);
    assert.deepEqual(await waitingIds(), [], "nothing is left on the collector's name");
    const mine = await withActor(collectorA, purpose, (dal) => dal.fieldCash.myUncounted());
    assert.equal(mine.lines.length, 0);
  });

  it("refuses a count that is short with no note, and keeps one that says why", async () => {
    await collect(collectorA, MEMBER_A, 15_000);
    const premiumIds = await waitingIds();
    await assert.rejects(
      withActor(managerA, purpose, (dal) =>
        dal.fieldCash.countIn({ collectorUserId: COLLECTOR_A.id, premiumIds, countedCents: 10_000, note: "" }),
      ),
      /Say what happened/,
    );
    await withActor(managerA, purpose, (dal) =>
      dal.fieldCash.countIn({
        collectorUserId: COLLECTOR_A.id,
        premiumIds,
        countedCents: 10_000,
        note: "R50 given as change at the last house, to be brought in tomorrow.",
      }),
    );
    const [handIn] = await withActor(managerA, purpose, (dal) => dal.fieldCash.recentHandIns());
    assert.equal(handIn.expectedCents - handIn.countedCents, 5_000, "the shortfall stays on the record");
  });

  it("is never done by the collector, in the data layer or the database", async () => {
    await collect(managerA, MEMBER_A, 15_000);
    const groups = await withActor(ownerA, purpose, (dal) => dal.fieldCash.waiting());
    const premiumIds = groups[0].lines.map((line) => line.premiumEventId);
    await assert.rejects(
      withActor(managerA, purpose, (dal) =>
        dal.fieldCash.countIn({ collectorUserId: MANAGER_A.id, premiumIds, countedCents: 15_000, note: null }),
      ),
      /Somebody else counts your cash in/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "CashHandIn" ("id", "tenantId", "collectorUserId", "premiumCount", "expectedCents", "countedCents", "confirmedByUserId")
           VALUES (gen_random_uuid(), $1, $2, 1, 15000, 15000, $2)`,
          [TENANT_A.id, MANAGER_A.id],
        ),
      ),
      /CashHandIn_counted_by_somebody_else/,
    );
  });

  it("is a manager's or the owner's, not office staff's", async () => {
    await collect(collectorA, MEMBER_A, 15_000);
    await assert.rejects(
      withActor(collectorA, purpose, (dal) => dal.fieldCash.waiting()),
      (error) => error instanceof AccessDeniedError,
    );
  });

  it("refuses when a premium was collected after the office opened the list", async () => {
    await collect(collectorA, MEMBER_A, 15_000);
    const premiumIds = await waitingIds();
    await collect(collectorA, MEMBER_A, 5_000);
    await assert.rejects(
      withActor(managerA, purpose, (dal) =>
        dal.fieldCash.countIn({ collectorUserId: COLLECTOR_A.id, premiumIds, countedCents: 15_000, note: null }),
      ),
      /changed since the page was opened/,
    );
  });

  it("cannot be made to add up to anything but its premiums", async () => {
    await collect(collectorA, MEMBER_A, 15_000);
    await assert.rejects(
      asTenant(app, TENANT_A.id, async (q) => {
        const { rows } = await q(
          `INSERT INTO "CashHandIn" ("id", "tenantId", "collectorUserId", "premiumCount", "expectedCents", "countedCents", "confirmedByUserId")
           VALUES (gen_random_uuid(), $1, $2, 1, 5000, 5000, $3) RETURNING "id"`,
          [TENANT_A.id, COLLECTOR_A.id, MANAGER_A.id],
        );
        await q(`UPDATE "PremiumEvent" SET "handInId" = $1 WHERE "recordedByUserId" = $2`, [rows[0].id, COLLECTOR_A.id]);
      }),
      /A hand-in covers 1 premiums of 15000 cents, and says 1 of 5000/,
    );
  });

  it("cannot be edited by the application once counted", async () => {
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`UPDATE "CashHandIn" SET "countedCents" = 0`)),
      /permission denied/,
    );
  });
});

describe("a recorded premium", () => {
  it("is not rewritten: not its amount, not its month", async () => {
    const row = await collect(collectorA, MEMBER_A, 15_000);
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`UPDATE "PremiumEvent" SET "amountCents" = 1500 WHERE "id" = $1`, [row.id])),
      /not rewritten/,
    );
  });

  it("cannot be handed in on another collector's hand-in", async () => {
    await collect(collectorA, MEMBER_A, 15_000);
    const mine = await collect(managerA, MEMBER_A, 15_000);
    await assert.rejects(
      asTenant(app, TENANT_A.id, async (q) => {
        const { rows } = await q(
          `INSERT INTO "CashHandIn" ("id", "tenantId", "collectorUserId", "premiumCount", "expectedCents", "countedCents", "confirmedByUserId")
           VALUES (gen_random_uuid(), $1, $2, 1, 15000, 15000, $3) RETURNING "id"`,
          [TENANT_A.id, COLLECTOR_A.id, USER_A.id],
        );
        await q(`UPDATE "PremiumEvent" SET "handInId" = $1 WHERE "id" = $2`, [rows[0].id, mine.id]);
      }),
      /its own collector took/,
    );
  });

  it("collected in the field cannot be written by hand as a refund", async () => {
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "PremiumEvent" ("id", "tenantId", "memberId", "kind", "amountCents", "period", "method", "recordedByUserId", "collectedInField")
           VALUES (gen_random_uuid(), $1, $2, 'REFUNDED', 100, $3, 'CASH', $4, true)`,
          [TENANT_A.id, MEMBER_A, PERIOD, COLLECTOR_A.id],
        ),
      ),
      /PremiumEvent_field_cash_is_cash_received/,
    );
  });
});

describe("two parlours", () => {
  it("never see each other's field cash or hand-ins", async () => {
    const row = await collect(collectorA, MEMBER_A, 15_000);
    const waitingB = await withActor(ownerB, purpose, (dal) => dal.fieldCash.waiting());
    assert.deepEqual(waitingB, []);
    const receiptFromB = await withActor(ownerB, purpose, (dal) => dal.fieldCash.receipt(row.id));
    assert.equal(receiptFromB, null);
    const premiumIds = [row.id];
    await assert.rejects(
      withActor(ownerB, purpose, (dal) =>
        dal.fieldCash.countIn({ collectorUserId: COLLECTOR_A.id, premiumIds, countedCents: 15_000, note: null }),
      ),
      /changed since the page was opened/,
      "parlour B cannot count parlour A's cash in",
    );
  });
});
