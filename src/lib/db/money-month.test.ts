/**
 * A month's money for the bookkeeper, read from the real database: every
 * kind of money event in the month, references and not names, another
 * parlour's money never, and the owner only.
 *
 *   npx tsx --test src/lib/db/money-month.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  CASE_A,
  CASE_B,
  MEMBER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";
import { moneyCsv } from "@/lib/money-export";
import { parlourDayOf } from "@/lib/parlour-time";

const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const context = { purpose: "test: a month's money for the bookkeeper", route: "/export/money" };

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

const thisMonth = () => parlourDayOf(new Date()).slice(0, 7);

describe("a month's money for the bookkeeper", () => {
  it("lists case payments, premiums and payouts in the month, by reference", async () => {
    await withActor(owner, context, async (dal) => {
      await dal.cases.recordPayment(CASE_A, { kind: "RECEIVED", amountCents: 500_000, method: "EFT", externalRef: "FNB-77" });
      await dal.cases.recordPayment(CASE_A, { kind: "REFUNDED", amountCents: 20_000, method: "EFT" });
      await dal.members.recordPremium(MEMBER_A, { kind: "RECEIVED", amountCents: 15_000, period: thisMonth(), method: "CASH" });
    });
    const claim = await withActor(owner, context, (dal) =>
      dal.members.openClaim(MEMBER_A, { slaDueAt: new Date(Date.now() + 86_400_000) }),
    );
    await withActor(owner, context, (dal) => dal.members.decideClaim(claim.id, { status: "APPROVED", basis: "Papers seen." }));
    await withActor(owner, context, (dal) =>
      dal.members.recordClaimPayout(claim.id, {
        amountCents: 1_000_000,
        paidTo: "Palesa Mokoena",
        paidOn: parlourDayOf(new Date()),
        providerReference: "PAY-9",
      }),
    );
    // Another parlour's money, in the same month.
    await withActor(ownerB, context, (dal) =>
      dal.cases.recordPayment(CASE_B, { kind: "RECEIVED", amountCents: 999_900, method: "CASH" }),
    );

    const { slug, rows } = await withActor(owner, context, (dal) => dal.account.moneyForMonth(thisMonth()));
    assert.equal(slug, TENANT_A.slug);
    assert.deepEqual(rows.map((row) => row.kind).sort(), [
      "CASE_PAYMENT_RECEIVED",
      "CASE_PAYMENT_REFUNDED",
      "CLAIM_PAYOUT",
      "PREMIUM_RECEIVED",
    ]);
    assert.ok(rows.every((row) => row.amountCents !== 999_900), "another parlour's money is not here");
    const csv = moneyCsv(rows);
    assert.match(csv, /A-C-001/);
    assert.match(csv, /A-0001/);
    assert.match(csv, /FNB-77/);
    assert.match(csv, /PAY-9/);
    assert.doesNotMatch(csv, /Palesa|Thandi|Nomsa/, "references, not names");

    const { rows: audit } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "action" = 'READ' AND "entity" = 'Tenant' AND "meta"->>'moneyForMonth' = $1`, [thisMonth()]),
    );
    assert.equal(audit.length, 1, "who downloaded the money is on the record");
  });

  it("leaves out another month, and refuses an admin and a month that is not one", async () => {
    await withActor(owner, context, (dal) =>
      dal.cases.recordPayment(CASE_A, { kind: "RECEIVED", amountCents: 500_000, method: "EFT" }),
    );
    const { rows } = await withActor(owner, context, (dal) => dal.account.moneyForMonth("2020-01"));
    assert.equal(rows.length, 0);
    await assert.rejects(
      withActor({ ...owner, role: "ADMIN" }, context, (dal) => dal.account.moneyForMonth(thisMonth())),
      AccessDeniedError,
    );
    await assert.rejects(
      withActor(owner, context, (dal) => dal.account.moneyForMonth("2026-13")),
      /Choose the month/,
    );
  });
});
