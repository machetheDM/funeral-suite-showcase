/**
 * Phase 1 payment slice: record money on a case as events, derive what is
 * still outstanding, and refuse a driver.
 *
 *   npx tsx --test src/lib/db/payment.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  deriveCaseMoneyPosition,
  quotedCentsFromDocuments,
} from "@/lib/payment-position";
import {
  TENANT_A,
  USER_A,
  DRIVER_A,
  CASE_A,
  CASE_B,
  adminPool,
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

const purpose = {
  purpose: "record what the family paid the parlour",
  route: "/cases",
};

async function issuePricedQuote(): Promise<void> {
  await withActor(ownerA, purpose, (dal) =>
    dal.tenantBranding.upsert({
      legalName: "Parlour A Memorial",
      address: "1 Main Road, Marble Hall",
      phone: "+27130000001",
    }),
  );
  await withActor(ownerA, purpose, (dal) =>
    dal.cases.addLine(CASE_A, {
      kind: "COFFIN",
      description: "Standard oak coffin",
      quantity: 1,
      unitPriceCents: 850000,
    }),
  );
  await withActor(ownerA, purpose, (dal) =>
    dal.cases.issueDocument(CASE_A, { kind: "QUOTE" }),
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

describe("payment events on a case", () => {
  it("derives outstanding from payment events and the frozen quotation", async () => {
    await issuePricedQuote();

    const payment = await withActor(ownerA, purpose, (dal) =>
      dal.cases.recordPayment(CASE_A, {
        kind: "RECEIVED",
        amountCents: 200000,
        method: "EFT",
        externalRef: "FAM-A-DEP",
      }),
    );

    assert.equal(payment.kind, "RECEIVED");
    assert.equal(payment.amountCents, 200000);
    assert.equal(payment.method, "EFT");
    assert.equal(payment.recordedByUserId, USER_A.id);
    assert.equal(payment.externalRef, "FAM-A-DEP");

    const file = await withActor(ownerA, purpose, (dal) => dal.cases.byId(CASE_A));
    assert.equal(file?.status, "IN_PROGRESS");
    const money = deriveCaseMoneyPosition({
      payments: file?.payments ?? [],
      quotedCents: quotedCentsFromDocuments(file?.documents ?? []),
    });
    assert.equal(money.receivedCents, 200000);
    assert.equal(money.refundedCents, 0);
    assert.equal(money.netReceivedCents, 200000);
    assert.equal(money.quotedCents, 850000);
    assert.equal(money.outstandingCents, 650000);

    // A line added after the quote must not rewrite what the family was shown.
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.addLine(CASE_A, {
        kind: "TENT",
        description: "Added after quote",
        quantity: 1,
        unitPriceCents: 250000,
      }),
    );
    const after = await withActor(ownerA, purpose, (dal) => dal.cases.byId(CASE_A));
    const moneyAfter = deriveCaseMoneyPosition({
      payments: after?.payments ?? [],
      quotedCents: quotedCentsFromDocuments(after?.documents ?? []),
    });
    assert.equal(moneyAfter.quotedCents, 850000);
    assert.equal(moneyAfter.outstandingCents, 650000);

    const listed = await withActor(ownerA, purpose, (dal) =>
      dal.payments.listForCase(CASE_A),
    );
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, payment.id);

    const trail = await withActor(ownerA, purpose, (dal) =>
      dal.auditTrail.forEntity("Payment", payment.id),
    );
    assert.ok(trail.some((row) => row.action === "CREATE"));
  });

  it("records a refund as its own event and refuses one larger than what was received", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.recordPayment(CASE_A, {
        kind: "RECEIVED",
        amountCents: 200000,
        method: "CASH",
      }),
    );

    const refund = await withActor(ownerA, purpose, (dal) =>
      dal.cases.recordPayment(CASE_A, {
        kind: "REFUNDED",
        amountCents: 50000,
        method: "CASH",
      }),
    );
    assert.equal(refund.kind, "REFUNDED");
    assert.equal(refund.amountCents, 50000);

    const listed = await withActor(ownerA, purpose, (dal) =>
      dal.payments.listForCase(CASE_A),
    );
    const money = deriveCaseMoneyPosition({
      payments: listed,
      quotedCents: null,
    });
    assert.equal(money.receivedCents, 200000);
    assert.equal(money.refundedCents, 50000);
    assert.equal(money.netReceivedCents, 150000);
    assert.equal(money.outstandingCents, null);

    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.recordPayment(CASE_A, {
          kind: "REFUNDED",
          amountCents: 150001,
          method: "EFT",
        }),
      ),
      (error: unknown) =>
        error instanceof Error &&
        /cannot exceed what this case has recorded as received/.test(error.message),
    );
  });

  it("leaves outstanding unknown until a quotation exists", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.recordPayment(CASE_A, {
        kind: "RECEIVED",
        amountCents: 100000,
        method: "EFT",
      }),
    );
    const file = await withActor(ownerA, purpose, (dal) => dal.cases.byId(CASE_A));
    assert.equal(file?.status, "IN_PROGRESS");
    const money = deriveCaseMoneyPosition({
      payments: file?.payments ?? [],
      quotedCents: quotedCentsFromDocuments(file?.documents ?? []),
    });
    assert.equal(money.receivedCents, 100000);
    assert.equal(money.quotedCents, null);
    assert.equal(money.outstandingCents, null);
  });

  it("refuses a zero or negative amount", async () => {
    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.recordPayment(CASE_A, {
          kind: "RECEIVED",
          amountCents: 0,
          method: "CASH",
        }),
      ),
      (error: unknown) =>
        error instanceof Error && /positive whole number of cents/.test(error.message),
    );
  });

  it("does not record a payment against another parlour's case", async () => {
    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.recordPayment(CASE_B, {
          kind: "RECEIVED",
          amountCents: 100,
          method: "CASH",
        }),
      ),
      (error: unknown) =>
        error instanceof Error && /Case not found in this parlour/.test(error.message),
    );
  });

  it("does not store a balance column on the case or the payment", async () => {
    const { rows } = await adminPool().query<{ column_name: string }>(
      `SELECT a.attname AS column_name
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname IN ('Case', 'Payment')
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND a.attname ILIKE '%balance%'`,
    );
    assert.equal(rows.length, 0);
  });

  it("refuses a driver who tries to record or read a payment", async () => {
    await assert.rejects(
      withActor(driverA, { purpose: "curiosity", route: "/cases" }, (dal) =>
        dal.cases.recordPayment(CASE_A, {
          kind: "RECEIVED",
          amountCents: 100,
          method: "CASH",
        }),
      ),
      (error: unknown) => error instanceof AccessDeniedError,
    );

    await assert.rejects(
      withActor(driverA, { purpose: "curiosity", route: "/cases" }, (dal) =>
        dal.payments.listForCase(CASE_A),
      ),
      AccessDeniedError,
    );

    const denied = await withActor(
      ownerA,
      { purpose: "test harness inspecting denials" },
      (dal) =>
        dal.unaudited.auditLog.findMany({
          where: { action: "ACCESS_DENIED", entity: "Payment" },
        }),
    );
    assert.ok(denied.length >= 1, "denied payment access left no trail");
    assert.equal(denied[0].actorEmail, DRIVER_A.email);
  });
});
