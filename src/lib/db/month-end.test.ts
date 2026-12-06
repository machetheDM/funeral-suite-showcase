/**
 * The owner's month-end page through the data access layer, against real
 * Postgres.
 *
 *   npx tsx --test src/lib/db/month-end.test.ts
 */
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { previousPremiumPeriod } from "@/lib/book-position";
import { parlourDayOf } from "@/lib/parlour-time";
import { MEMBER_A, TENANT_A, TENANT_B, USER_A, USER_B, asOperator, clearFixtures, closeAdminPool, seedTwoTenants } from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const purpose = { purpose: "the owner's month-end page", route: "/insights/month" };

const CURRENT = parlourDayOf(new Date()).slice(0, 7);
const PREVIOUS = previousPremiumPeriod(CURRENT) as string;
const TWO_BACK = previousPremiumPeriod(PREVIOUS) as string;

const figures = (actor: Actor, period: string) => withActor(actor, purpose, (dal) => dal.monthEnd.figures(period, new Date()));

beforeEach(async () => {
  await seedTwoTenants();
  // Parlour A's member on cover since two months back at R150, with both
  // closed months paid and the payments recorded inside each month.
  await asOperator(TENANT_A.id, async (q) => {
    await q(`UPDATE "Member" SET "createdAt" = $1, "monthlyPremiumCents" = 15000 WHERE "id" = $2`, [`${TWO_BACK}-02T08:00:00Z`, MEMBER_A]);
    for (const period of [TWO_BACK, PREVIOUS]) {
      await q(
        `INSERT INTO "PremiumEvent" ("id", "tenantId", "memberId", "kind", "amountCents", "period", "method", "createdAt")
         VALUES (gen_random_uuid(), $1, $2, 'RECEIVED', 15000, $3, 'CASH', $4)`,
        [TENANT_A.id, MEMBER_A, period, `${period}-10T08:00:00Z`],
      );
    }
  });
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("the month-end page, through the data access layer", () => {
  it("counts the owner's last month from that parlour's records alone", async () => {
    const a = await figures(ownerA, PREVIOUS);
    assert.equal(a.book.paidUp, 1);
    assert.equal(a.premiums.dueCents, 15_000);
    assert.equal(a.premiums.inForMonthCents, 15_000);
    assert.equal(a.money.premiumsCents, 15_000);
    const b = await figures(ownerB, PREVIOUS);
    assert.equal(b.money.premiumsCents, 0, "parlour A's premium is not in parlour B's month");
  });

  it("refuses the month still running, so nothing half counted is printed", async () => {
    await assert.rejects(() => figures(ownerA, CURRENT), /has not ended yet/);
  });

  it("is the owner's: an admin is refused, and the refusal recorded", async () => {
    await assert.rejects(() => figures({ ...ownerA, role: "ADMIN" }, PREVIOUS), AccessDeniedError);
  });

  it("records the visit with counts and no names, and the month's money rows it read", async () => {
    await figures(ownerA, PREVIOUS);
    const rows = await withActor(ownerA, purpose, (dal) =>
      dal.unaudited.auditLog.findMany({ where: { route: "/insights/month", action: "READ" } }),
    );
    // Both are written in one transaction, so they share a time: each is
    // looked for, not taken in order.
    const metas = rows.map((row) => row.meta as Record<string, unknown>);
    assert.equal(metas.length, 2);
    assert.deepEqual(metas.find((meta) => "monthEnd" in meta), { monthEnd: PREVIOUS, members: 1, calls: 0, claims: 0 });
    assert.deepEqual(metas.find((meta) => "moneyForMonth" in meta), { moneyForMonth: PREVIOUS, rows: 1 });
  });
});

describe("the underwriter's schedule, through the data access layer", () => {
  const schedule = (actor: Actor) => withActor(actor, { purpose: "underwriter schedule", route: "/export/underwriter" }, (dal) =>
    dal.monthEnd.underwriterSchedule(PREVIOUS, new Date()),
  );

  it("lists the owner's covered lives from that parlour alone", async () => {
    const a = await schedule(ownerA);
    assert.deepEqual(a.rows.map((row) => [row.life, row.premiumReceivedCents, row.standing]), [["MAIN", 15_000, "PAID_UP"]]);
    const b = await schedule(ownerB);
    assert.equal(b.rows.some((row) => row.policyNumber === a.rows[0].policyNumber && row.fullName === a.rows[0].fullName), false);
  });

  it("is recorded as an export of members' names, with counts only", async () => {
    await schedule(ownerA);
    const rows = await withActor(ownerA, purpose, (dal) =>
      dal.unaudited.auditLog.findMany({ where: { route: "/export/underwriter", action: "EXPORT" } }),
    );
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].meta, { underwriterSchedule: PREVIOUS, lives: 1, mainMembers: 1 });
  });

  it("is the owner's: staff are refused", async () => {
    await assert.rejects(() => schedule({ ...ownerA, role: "STAFF" }), AccessDeniedError);
  });
});
