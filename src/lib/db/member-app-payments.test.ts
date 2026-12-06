/**
 * Paying a premium from the member's app (migration 20261117120000;
 * docs/PLAN.md §4), through the code that writes it and the database's
 * guards together: the owner's switch, the member's Pay step, and the
 * provider's signed notice landing as premium events.
 *
 *   npx tsx --test src/lib/db/member-app-payments.test.ts
 *
 * Each test starts from a fresh pair of parlours with parlour A's member
 * app open (a DEMO parlour) and its member owing R150 for this month.
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { paymentOffer, startAppPayment } from "@/lib/auth/member-payments";
import { readDemonstrationCheckout, signedDemonstrationNotice, type DemonstrationCheckout } from "@/lib/payments/demonstration";
import { receiveNotice } from "@/lib/payments/notice";
import { isRefusal } from "@/lib/refusal";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { withTenant } from "./tenant-context";
import {
  DRIVER_A,
  MEMBER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  asOperator,
  clearFixtures,
  closeAdminPool,
  enrolFixturePhone,
  openMemberApp,
  seedTwoTenants,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const owner = { purpose: "test: owner's switch for paying from the app", route: "/account" };
const paying = { purpose: "test: member pays from the app", route: "/my/payments" };
const PREMIUM = 15_000;

let undo: (() => Promise<void>) | undefined;

async function rows(sql: string, tenantId: string = TENANT_A.id, params: unknown[] = []) {
  return asOperator(tenantId, async (q) => (await q(sql, params)).rows);
}

async function switchOn(actor: Actor = ownerA): Promise<void> {
  await withActor(actor, owner, async (dal) => {
    await dal.paymentSettings.connectDemonstration();
    await dal.paymentSettings.setMemberPayments(true);
  });
}

/** Starts a payment for this month and returns the signed checkout the phone was sent to. */
async function startAndCheckout(): Promise<DemonstrationCheckout> {
  const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
  const offer = await paymentOffer(phone, paying);
  assert.equal(offer.kind, "OFFER");
  const started = await startAppPayment(phone, offer.kind === "OFFER" ? offer.period : "", paying);
  assert.equal(started.kind, "GO");
  const url = new URL(started.kind === "GO" ? started.url : "", "http://localhost");
  const checkout = readDemonstrationCheckout(url.searchParams.get("c") ?? undefined, url.searchParams.get("s") ?? undefined);
  assert.ok(checkout, "the checkout the phone is sent to is signed and readable");
  return checkout;
}

async function notify(checkout: DemonstrationCheckout, outcome: "PAID" | "FAILED" | "REVERSED", reference = "DEMO-1") {
  const { body, headers } = signedDemonstrationNotice(checkout, outcome, outcome === "FAILED" ? null : "CARD", reference);
  return receiveNotice("DEMONSTRATION", checkout.tenantId, body, headers);
}

before(async () => {
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
  undo = await openMemberApp(TENANT_A.id);
  await rows(`UPDATE "Member" SET "monthlyPremiumCents" = $2 WHERE "id" = $1`, TENANT_A.id, [MEMBER_A, PREMIUM]);
});

afterEach(async () => {
  await undo?.();
  undo = undefined;
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("the owner's switch", () => {
  it("is off until the owner switches it on, and the member sees no Pay step", async () => {
    const view = await withActor(ownerA, owner, (dal) => dal.paymentSettings.get());
    assert.equal(view.memberPaymentsOn, false);
    assert.equal(view.provider, null);
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    assert.deepEqual(await paymentOffer(phone, paying), { kind: "OFF" });
  });

  it("cannot be switched on before a merchant account is connected", async () => {
    await assert.rejects(
      withActor(ownerA, owner, (dal) => dal.paymentSettings.setMemberPayments(true)),
      (error: unknown) => isRefusal(error) && /merchant account/.test((error as Error).message),
    );
  });

  it("is the owner's alone", async () => {
    await assert.rejects(withActor(driverA, owner, (dal) => dal.paymentSettings.get()));
  });

  it("records who switched it, in the row and the trail", async () => {
    await switchOn();
    const [row] = await rows(`SELECT * FROM "PaymentSettings" WHERE "tenantId" = $1`, TENANT_A.id, [TENANT_A.id]);
    assert.equal(row.memberPaymentsOn, true);
    assert.equal(row.changedByUserId, USER_A.id);
    assert.equal(row.merchantAccount, `demo-${TENANT_A.slug}`);
    const trail = await rows(
      `SELECT meta FROM "AuditLog" WHERE "entity" = 'PaymentSettings' AND "action" = 'UPDATE' AND "actorId" = $1`,
      TENANT_A.id,
      [USER_A.id],
    );
    assert.ok(trail.some((r) => (r.meta as { memberPaymentsOn?: boolean }).memberPaymentsOn === true));
  });

  it("never connects the demonstration provider in a live parlour, whatever the application says", async () => {
    await setTenantKind(TENANT_B.id, "LIVE");
    await assert.rejects(withActor(ownerB, owner, (dal) => dal.paymentSettings.connectDemonstration()), isRefusal);
    await assert.rejects(
      rows(
        `INSERT INTO "PaymentSettings" ("id", "tenantId", "provider", "merchantAccount", "connectedAt", "connectedByUserId", "changedByUserId")
         VALUES (gen_random_uuid(), $1, 'DEMONSTRATION', 'demo-x', now(), $2, $2)`,
        TENANT_B.id,
        [TENANT_B.id, USER_B.id],
      ),
      /moves no money/,
    );
  });

  it("refuses on without an account at the database too", async () => {
    await assert.rejects(
      rows(
        `INSERT INTO "PaymentSettings" ("id", "tenantId", "memberPaymentsOn", "changedByUserId") VALUES (gen_random_uuid(), $1, true, $2)`,
        TENANT_A.id,
        [TENANT_A.id, USER_A.id],
      ),
      /PaymentSettings_on_needs_an_account/,
    );
  });
});

describe("a member paying from the app", () => {
  it("is offered the oldest month still owed, for what it still owes", async () => {
    await switchOn();
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const offer = await paymentOffer(phone, paying);
    assert.equal(offer.kind, "OFFER");
    assert.equal(offer.kind === "OFFER" && offer.amountCents, PREMIUM);
  });

  it("records a RECEIVED premium once the provider's signed notice says it was paid, and only once", async () => {
    await switchOn();
    const checkout = await startAndCheckout();
    assert.equal(checkout.amountCents, PREMIUM);

    assert.equal(await notify(checkout, "PAID"), "recorded");
    assert.equal(await notify(checkout, "PAID", "DEMO-1-again"), "already");

    const premiums = await rows(`SELECT * FROM "PremiumEvent" WHERE "memberId" = $1`, TENANT_A.id, [MEMBER_A]);
    assert.equal(premiums.length, 1);
    assert.equal(premiums[0].kind, "RECEIVED");
    assert.equal(premiums[0].amountCents, PREMIUM);
    assert.equal(premiums[0].method, "CARD");
    assert.equal(premiums[0].recordedByUserId, null);
    const [notice] = await rows(`SELECT * FROM "AppPaymentNotice"`);
    assert.equal(notice.premiumEventId, premiums[0].id);

    // Paid up: nothing is offered now.
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    assert.deepEqual(await paymentOffer(phone, paying), { kind: "NOTHING_OWED" });
  });

  it("records a failure as a notice and no premium", async () => {
    await switchOn();
    const checkout = await startAndCheckout();
    assert.equal(await notify(checkout, "FAILED"), "recorded");
    assert.equal((await rows(`SELECT 1 FROM "PremiumEvent"`)).length, 0);
    assert.equal(await notify(checkout, "PAID"), "refused");
  });

  it("records a reversal as a refund beside the receipt, never as an edit", async () => {
    await switchOn();
    const checkout = await startAndCheckout();
    assert.equal(await notify(checkout, "REVERSED"), "refused", "nothing to reverse before it was paid");
    await notify(checkout, "PAID");
    assert.equal(await notify(checkout, "REVERSED", "DEMO-2"), "recorded");
    const kinds = (await rows(`SELECT "kind" FROM "PremiumEvent" ORDER BY "createdAt"`)).map((r) => r.kind);
    assert.deepEqual(kinds, ["RECEIVED", "REFUNDED"]);
  });

  it("refuses a notice that is not signed, or that names another parlour", async () => {
    await switchOn();
    const checkout = await startAndCheckout();
    const { body } = signedDemonstrationNotice(checkout, "PAID", "CARD", "DEMO-1");
    assert.equal(await receiveNotice("DEMONSTRATION", TENANT_A.id, body, new Headers()), "not-signed");
    const forged = Buffer.from(body.toString("utf8").replace(String(PREMIUM), "1"));
    const { headers } = signedDemonstrationNotice(checkout, "PAID", "CARD", "DEMO-1");
    assert.equal(await receiveNotice("DEMONSTRATION", TENANT_A.id, forged, headers), "not-signed");
    assert.equal(await notify({ ...checkout, tenantId: TENANT_B.id }, "PAID"), "refused");
    assert.equal((await rows(`SELECT 1 FROM "PremiumEvent"`)).length, 0);
    assert.equal((await rows(`SELECT 1 FROM "PremiumEvent"`, TENANT_B.id)).length, 0);
  });

  it("refuses a checkout whose amount was edited in the address", async () => {
    await switchOn();
    const checkout = await startAndCheckout();
    const edited = Buffer.from(JSON.stringify({ ...checkout, amountCents: 100 })).toString("base64url");
    assert.equal(readDemonstrationCheckout(edited, "0".repeat(64)), null);
  });

  it("is offered nothing once the owner switches it off, and the database refuses a start", async () => {
    await switchOn();
    await withActor(ownerA, owner, (dal) => dal.paymentSettings.setMemberPayments(false));
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    assert.deepEqual(await paymentOffer(phone, paying), { kind: "OFF" });
    assert.equal((await startAppPayment(phone, "2026-11", paying)).kind, "OFF");
    await assert.rejects(
      rows(
        `INSERT INTO "AppPayment" ("id", "tenantId", "memberId", "period", "amountCents", "provider", "merchantAccount", "startedOnDeviceId", "startedInSessionId")
         VALUES (gen_random_uuid(), $1, $2, '2026-11', 100, 'DEMONSTRATION', $3, $4, $5)`,
        TENANT_A.id,
        [TENANT_A.id, MEMBER_A, `demo-${TENANT_A.slug}`, phone.deviceId, phone.sessionId],
      ),
      /does not take payments from the app/,
    );
  });

  it("starts nothing when the month offered is no longer the one owed", async () => {
    await switchOn();
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    assert.equal((await startAppPayment(phone, "1999-01", paying)).kind, "CHANGED");
  });

  it("keeps what was started and what the provider said: the application can change neither", async () => {
    await switchOn();
    const checkout = await startAndCheckout();
    await notify(checkout, "PAID");
    const granted = await rows(
      `SELECT table_name, privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'app_user' AND table_name IN ('AppPayment', 'AppPaymentNotice', 'PaymentSettings')
        ORDER BY table_name, privilege_type`,
    );
    const by = (table: string) => granted.filter((r) => r.table_name === table).map((r) => r.privilege_type);
    assert.deepEqual(by("AppPayment"), ["INSERT", "SELECT"]);
    assert.deepEqual(by("AppPaymentNotice"), ["INSERT", "SELECT"]);
    assert.deepEqual(by("PaymentSettings"), ["INSERT", "SELECT", "UPDATE"]);
  });

  it("never lets one parlour see another's payments, as the application's own role", async () => {
    await switchOn();
    await startAndCheckout();
    const fromB = await withTenant(TENANT_B.id, async (tx) => ({
      started: await tx.appPayment.count(),
      settings: await tx.paymentSettings.count(),
    }));
    assert.deepEqual(fromB, { started: 0, settings: 0 });
    const fromA = await withTenant(TENANT_A.id, (tx) => tx.appPayment.count({ where: { memberId: MEMBER_A } }));
    assert.equal(fromA, 1);
  });
});
