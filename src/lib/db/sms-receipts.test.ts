/**
 * Receipts by SMS to a live parlour's members: what may leave, to whom, and
 * what the database refuses whatever the code says. BulkSMS is a stand-in.
 *
 *   npx tsx --test src/lib/db/sms-receipts.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { SUGGESTED_WORDING } from "@/lib/member-messages";
import { parlourDayOf } from "@/lib/parlour-time";
import type { Fetch } from "@/lib/sms/bulksms";
import { sendWaitingReceipts } from "@/lib/sms/demonstration-sender";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  appPool,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };

const purpose = { purpose: "test SMS receipts", route: "/messages" };
const PERIOD = parlourDayOf(new Date()).slice(0, 7);
const config = { tokenId: "token-id", tokenSecret: "token-secret" };
const premium = { kind: "RECEIVED" as const, amountCents: 15_000, period: PERIOD, method: "CASH" as const };

function fakeBulkSms() {
  const sent: { to: string; body: string }[] = [];
  let next = 5000;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const [message] = JSON.parse(String(init?.body)) as { to: string; body: string }[];
    sent.push({ to: message.to, body: message.body });
    return new Response(JSON.stringify([{ id: String(next++), status: { type: "ACCEPTED" } }]), { status: 201 });
  }) as Fetch;
  return { fetchImpl, sent };
}

/** A member who gave a number for their cover and agreed to SMS, or did not. */
async function member(owner: Actor, no: string, contact: { phone: string | null; sms: boolean }) {
  const row = await withActor(owner, purpose, (dal) =>
    dal.members.create({ membershipNo: no, fullName: "Kabelo Sithole", monthlyPremiumCents: 15_000 }),
  );
  if (contact.phone) {
    await withActor(owner, purpose, (dal) =>
      dal.members.setMessageContact(row.id, { phone: contact.phone, smsConsent: contact.sms, whatsappConsent: false }),
    );
  }
  return row;
}

async function receiptsOn(owner: Actor) {
  await withActor(owner, purpose, (dal) => dal.messages.saveTemplate("PREMIUM_RECEIVED", SUGGESTED_WORDING.PREMIUM_RECEIVED));
  await withActor(owner, purpose, (dal) => dal.messages.switchSmsReceipts(true));
}

async function messages(owner: Actor) {
  return withActor(owner, purpose, (dal) => dal.unaudited.memberMessage.findMany({ orderBy: { createdAt: "asc" } }));
}

let app: Pool;

before(() => {
  app = appPool();
});

beforeEach(async () => {
  await seedTwoTenants();
});

after(async () => {
  await app.end();
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("switching SMS receipts on", () => {
  it("is refused in a demo parlour, in the data layer and in the database", async () => {
    await setTenantKind(TENANT_A.id, "DEMO");
    await withActor(ownerA, purpose, (dal) => dal.messages.saveTemplate("PREMIUM_RECEIVED", SUGGESTED_WORDING.PREMIUM_RECEIVED));
    await assert.rejects(withActor(ownerA, purpose, (dal) => dal.messages.switchSmsReceipts(true)), /Only a live parlour/);
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "MessageSettings" ("id", "tenantId", "smsReceiptsOnAt", "smsReceiptsOnByUserId")
           VALUES (gen_random_uuid(), $1, now(), $2)`,
          [TENANT_A.id, USER_A.id],
        ),
      ),
      /Only a live parlour sends receipts/,
    );
  });

  it("needs wording a person approved", async () => {
    await assert.rejects(withActor(ownerA, purpose, (dal) => dal.messages.switchSmsReceipts(true)), /Approve the receipt's wording/);
  });

  it("is the owner's alone", async () => {
    const manager: Actor = { ...ownerA, role: "ADMIN" };
    await assert.rejects(withActor(manager, purpose, (dal) => dal.messages.switchSmsReceipts(true)));
  });
});

describe("a receipt to a member", () => {
  it("goes to the number they gave for their cover, with its receipt number", async () => {
    const kabelo = await member(ownerA, "A-SMS-1", { phone: "0825550148", sms: true });
    await receiptsOn(ownerA);
    await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(kabelo.id, premium));
    const bulk = fakeBulkSms();

    const outcome = await sendWaitingReceipts(ownerA, { config, fetchImpl: bulk.fetchImpl, dailyLimit: 10 });

    assert.equal(outcome.sent, 1);
    assert.equal(bulk.sent.length, 1);
    assert.equal(bulk.sent[0].to, "27825550148");
    assert.match(bulk.sent[0].body, /Receipt No\. 1\./);
    assert.doesNotMatch(bulk.sent[0].body, /DEMONSTRATION/);
    const [row] = await messages(ownerA);
    assert.equal(row.demonstration, false);
    assert.equal(row.status, "SENT");
    assert.equal(row.providerMessageId, "5000");
  });

  it("is not written for a member who has not agreed to SMS, or gave no number", async () => {
    const noConsent = await member(ownerA, "A-SMS-2", { phone: "0825550149", sms: false });
    const noNumber = await member(ownerA, "A-SMS-3", { phone: null, sms: false });
    await receiptsOn(ownerA);
    await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(noConsent.id, premium));
    await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(noNumber.id, premium));
    assert.deepEqual(await messages(ownerA), []);
  });

  it("is not written while receipts are off", async () => {
    const kabelo = await member(ownerA, "A-SMS-4", { phone: "0825550148", sms: true });
    await withActor(ownerA, purpose, (dal) => dal.messages.saveTemplate("PREMIUM_RECEIVED", SUGGESTED_WORDING.PREMIUM_RECEIVED));
    await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(kabelo.id, premium));
    assert.deepEqual(await messages(ownerA), []);
  });

  it("is not sent once the member has said stop, even if it was already waiting", async () => {
    const kabelo = await member(ownerA, "A-SMS-5", { phone: "0825550148", sms: true });
    await receiptsOn(ownerA);
    await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(kabelo.id, premium));
    await withActor(ownerA, purpose, (dal) => dal.members.stopMessages(kabelo.id));
    const bulk = fakeBulkSms();

    const outcome = await sendWaitingReceipts(ownerA, { config, fetchImpl: bulk.fetchImpl, dailyLimit: 10 });

    assert.equal(outcome.sent, 0);
    assert.equal(outcome.refused, 1);
    assert.deepEqual(bulk.sent, []);
    const [row] = await messages(ownerA);
    assert.equal(row.status, "WAITING", "kept, and shown, never sent");
  });

  it("stops at the day's limit, and what is over it waits", async () => {
    const kabelo = await member(ownerA, "A-SMS-6", { phone: "0825550148", sms: true });
    await receiptsOn(ownerA);
    for (let i = 0; i < 3; i += 1) {
      await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(kabelo.id, premium));
    }
    const bulk = fakeBulkSms();
    const outcome = await sendWaitingReceipts(ownerA, { config, fetchImpl: bulk.fetchImpl, dailyLimit: 2 });
    assert.equal(outcome.sent, 2);
    assert.equal(outcome.overLimit, 1);
  });

  it("cannot be readdressed to another number in the database", async () => {
    const kabelo = await member(ownerA, "A-SMS-7", { phone: "0825550148", sms: true });
    await receiptsOn(ownerA);
    await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(kabelo.id, premium));
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(`UPDATE "MemberMessage" SET "toPhone" = '+27821230099', "status" = 'SENDING' WHERE "memberId" = $1`, [kabelo.id]),
      ),
      /to the number the member gave for their cover/,
    );
  });

  it("is the only message to a member that may leave: a reminder stays waiting", async () => {
    const kabelo = await member(ownerA, "A-SMS-8", { phone: "0825550148", sms: true });
    await receiptsOn(ownerA);
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "MemberMessage" ("id", "tenantId", "memberId", "kind", "period", "channel", "toPhone", "body", "status", "demonstration", "sentAt", "providerMessageId")
           VALUES (gen_random_uuid(), $1, $2, 'MISSED_PREMIUM', $3, 'SMS', '+27825550148', 'x', 'SENT', false, now(), '1')`,
          [TENANT_A.id, kabelo.id, PERIOD],
        ),
      ),
      /only_demonstrations_and_receipts_leave|written waiting/,
    );
  });

  it("from one parlour is never taken by another's sender", async () => {
    const kabelo = await member(ownerA, "A-SMS-9", { phone: "0825550148", sms: true });
    await receiptsOn(ownerA);
    await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(kabelo.id, premium));
    const bulk = fakeBulkSms();
    const outcome = await sendWaitingReceipts(ownerB, { config, fetchImpl: bulk.fetchImpl, dailyLimit: 10 });
    assert.equal(outcome.sent, 0);
    assert.deepEqual(bulk.sent, []);
  });
});

describe("the owner's preview", () => {
  it("shows what each recent premium would have sent, and to whom, or why nothing", async () => {
    const kabelo = await member(ownerA, "A-SMS-10", { phone: "0825550148", sms: true });
    const quiet = await member(ownerA, "A-SMS-11", { phone: "0825550149", sms: false });
    await withActor(ownerA, purpose, (dal) => dal.messages.saveTemplate("PREMIUM_RECEIVED", SUGGESTED_WORDING.PREMIUM_RECEIVED));
    await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(kabelo.id, premium));
    await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(quiet.id, premium));
    const preview = await withActor(ownerA, purpose, (dal) => dal.messages.smsReceiptsPreview());
    const byMember = new Map(preview.lines.map((line) => [line.memberId, line]));
    const send = byMember.get(kabelo.id);
    assert.equal(send?.outcome, "SEND");
    assert.ok(send?.outcome === "SEND" && send.toPhone === "+27825550148");
    assert.deepEqual(
      (({ outcome, ...rest }) => ({ outcome, reason: "reason" in rest ? rest.reason : null }))(byMember.get(quiet.id)!),
      { outcome: "NONE", reason: "NO_CONSENT" },
    );
    assert.deepEqual(await messages(ownerA), [], "a preview writes no message");
  });
});
