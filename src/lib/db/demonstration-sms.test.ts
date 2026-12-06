/**
 * Demonstration SMS, through the data layer and the database's own guards,
 * with a stand-in for BulkSMS. What these prove is what may leave: a
 * demonstration by SMS to a stand-in who has not been removed, within the
 * day's limit, and never a message to a member.
 *
 *   npx tsx --test src/lib/db/demonstration-sms.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { SUGGESTED_WORDING } from "@/lib/member-messages";
import { parlourDayOf } from "@/lib/parlour-time";
import type { Fetch } from "@/lib/sms/bulksms";
import {
  DEFAULT_TRIAL_DAILY_LIMIT,
  checkDemonstrationDelivery,
  sendWaitingDemonstrations,
  trialDemonstrationDailyLimit,
} from "@/lib/sms/demonstration-sender";
import {
  MEMBER_T,
  TENANT_A,
  TENANT_B,
  TENANT_T,
  USER_A,
  USER_B,
  USER_T,
  seedTwoTenants,
  seedTrialFixture,
  clearFixtures,
  closeAdminPool,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const ownerT: Actor = { userId: USER_T.id, tenantId: TENANT_T.id, email: USER_T.email, role: "OWNER" };

const purpose = { purpose: "test demonstration SMS", route: "/messages" };
const PERIOD = parlourDayOf(new Date()).slice(0, 7);
const config = { tokenId: "token-id", tokenSecret: "token-secret" };
const premium = { kind: "RECEIVED" as const, amountCents: 15_000, period: PERIOD, method: "CASH" as const };

/** A BulkSMS that accepts everything and remembers who it was asked to text. */
function fakeBulkSms(answer: (to: string) => { status: number; body: unknown } = () => ({ status: 201, body: null })) {
  const sentTo: string[] = [];
  let next = 1000;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const [message] = JSON.parse(String(init?.body)) as { to: string }[];
    sentTo.push(message.to);
    const { status, body } = answer(message.to);
    const reply = body ?? [{ id: String(next++), type: "SENT", to: message.to, body: "", status: { type: "ACCEPTED" } }];
    return new Response(JSON.stringify(reply), { status });
  }) as Fetch;
  return { fetchImpl, sentTo };
}

async function demonstrationWith(owner: Actor, prefix: string, standIns: { name: string; phone: string; channel: "SMS" | "WHATSAPP" }[]) {
  const member = await withActor(owner, purpose, (dal) =>
    dal.members.create({ membershipNo: `${prefix}-SMS-1`, fullName: "Kabelo Sithole", monthlyPremiumCents: 15_000 }),
  );
  await withActor(owner, purpose, (dal) =>
    dal.members.setMessageContact(member.id, { phone: "0825550148", smsConsent: true, whatsappConsent: false }),
  );
  await withActor(owner, purpose, (dal) =>
    dal.messages.saveSettings({ mode: "DEMONSTRATION", reminderDay: 5, howToPay: "Pay at the office.", holdDaysAfterClaim: 30 }),
  );
  await withActor(owner, purpose, (dal) => dal.messages.saveTemplate("PREMIUM_RECEIVED", SUGGESTED_WORDING.PREMIUM_RECEIVED));
  const people = [];
  for (const person of standIns) {
    people.push(await withActor(owner, purpose, (dal) => dal.messages.addStandIn({ ...person, agreed: true })));
  }
  return { member, people };
}

/** Records a premium, which writes a demonstration receipt to the first stand-in. */
async function receiptFor(owner: Actor, memberId: string) {
  await withActor(owner, purpose, (dal) => dal.members.recordPremium(memberId, premium));
}

async function messages(owner: Actor) {
  return withActor(owner, purpose, (dal) => dal.unaudited.memberMessage.findMany({ orderBy: { createdAt: "asc" } }));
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

describe("sending a demonstration by SMS", () => {
  it("texts the stand-in's own number and records the id BulkSMS gave it", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    const bulk = fakeBulkSms();

    const outcome = await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl });

    assert.deepEqual(outcome, { sent: 1, failed: 0, overLimit: 0, configured: true });
    assert.deepEqual(bulk.sentTo, ["27821230001"], "the stand-in, and not the member's 082 555 0148");
    const [row] = await messages(ownerA);
    assert.equal(row.status, "SENT");
    assert.equal(row.providerMessageId, "1000");
    assert.ok(row.sentAt);
  });

  it("sends nothing and asks nobody when this deployment has no BulkSMS token", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    const bulk = fakeBulkSms();

    const outcome = await sendWaitingDemonstrations(ownerA, { config: null, fetchImpl: bulk.fetchImpl });

    assert.equal(outcome.configured, false);
    assert.deepEqual(bulk.sentTo, []);
    assert.equal((await messages(ownerA))[0].status, "WAITING");
  });

  it("leaves a WhatsApp stand-in's message written, because there is no WhatsApp sender", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "WHATSAPP" }]);
    await receiptFor(ownerA, member.id);
    const bulk = fakeBulkSms();

    await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl });

    assert.deepEqual(bulk.sentTo, []);
    assert.equal((await messages(ownerA))[0].status, "WAITING");
  });

  it("does not text a stand-in who was removed after the message was written", async () => {
    const { member, people } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    await withActor(ownerA, purpose, (dal) => dal.messages.removeStandIn(people[0].id));
    const bulk = fakeBulkSms();

    await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl });

    assert.deepEqual(bulk.sentTo, []);
  });

  it("writes BulkSMS's refusal on the message, where the parlour reads it", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    const bulk = fakeBulkSms(() => ({ status: 403, body: { title: "Insufficient Credits", detail: "You do not have enough credits" } }));

    const outcome = await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl });

    assert.equal(outcome.failed, 1);
    const [row] = await messages(ownerA);
    assert.equal(row.status, "FAILED");
    assert.match(row.reason ?? "", /not have enough credits/);
  });

  it("stops at the day's limit and leaves the rest waiting, not dropped", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    await receiptFor(ownerA, member.id);
    await receiptFor(ownerA, member.id);
    const bulk = fakeBulkSms();

    const first = await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl, dailyLimit: 2 });
    const second = await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl, dailyLimit: 2 });

    assert.deepEqual([first.sent, first.overLimit], [2, 1]);
    assert.deepEqual([second.sent, second.overLimit], [0, 1], "sent earlier today still counts");
    assert.equal(bulk.sentTo.length, 2);
    assert.deepEqual((await messages(ownerA)).map((row) => row.status).sort(), ["SENT", "SENT", "WAITING"]);
  });

  it("does not send a message again that was taken and never answered", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    // Taken, then the process died before BulkSMS answered.
    await withActor(ownerA, purpose, (dal) => dal.messages.takeDemonstrationSms(20, DEFAULT_TRIAL_DAILY_LIMIT));
    const bulk = fakeBulkSms();

    await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl });

    assert.deepEqual(bulk.sentTo, []);
    assert.equal((await messages(ownerA))[0].status, "SENDING");
  });

  it("does not take parlour B's waiting messages when parlour A sends", async () => {
    await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    const { member: memberB } = await demonstrationWith(ownerB, "B", [{ name: "Worker Two", phone: "0821230002", channel: "SMS" }]);
    await receiptFor(ownerB, memberB.id);
    const bulk = fakeBulkSms();

    await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl });

    assert.deepEqual(bulk.sentTo, []);
    assert.equal((await messages(ownerB))[0].status, "WAITING");
  });
});

describe("a trial parlour's own daily number", () => {
  it("is five a day unless BULKSMS_TRIAL_DAILY_LIMIT says otherwise, and a blank value is not zero", () => {
    assert.equal(DEFAULT_TRIAL_DAILY_LIMIT, 5);
    assert.equal(trialDemonstrationDailyLimit({}), 5);
    assert.equal(trialDemonstrationDailyLimit({ BULKSMS_TRIAL_DAILY_LIMIT: "" }), 5);
    assert.equal(trialDemonstrationDailyLimit({ BULKSMS_TRIAL_DAILY_LIMIT: "two" }), 5);
    assert.equal(trialDemonstrationDailyLimit({ BULKSMS_TRIAL_DAILY_LIMIT: "0" }), 0);
    assert.equal(trialDemonstrationDailyLimit({ BULKSMS_TRIAL_DAILY_LIMIT: "3" }), 3);
  });

  /** The trial fixture in demonstration mode, with three receipts waiting for its stand-in. */
  async function trialWithThreeWaiting() {
    await seedTrialFixture();
    // The trial's one made-up holder, with a number from the 082 000 block
    // the database requires in a trial, and a staff member's own phone as
    // the stand-in the receipts actually go to.
    await withActor(ownerT, purpose, (dal) =>
      dal.members.setMessageContact(MEMBER_T, { phone: "0820000101", smsConsent: true, whatsappConsent: false }),
    );
    await withActor(ownerT, purpose, (dal) =>
      dal.messages.saveSettings({ mode: "DEMONSTRATION", reminderDay: 5, howToPay: "Pay at the office.", holdDaysAfterClaim: 30 }),
    );
    await withActor(ownerT, purpose, (dal) => dal.messages.saveTemplate("PREMIUM_RECEIVED", SUGGESTED_WORDING.PREMIUM_RECEIVED));
    await withActor(ownerT, purpose, (dal) =>
      dal.messages.addStandIn({ name: "Worker Three", phone: "0821230003", channel: "SMS", agreed: true }),
    );
    for (let i = 0; i < 3; i++) await receiptFor(ownerT, MEMBER_T);
  }

  it("a trial parlour takes at most its own daily number of demonstration SMS", async () => {
    await trialWithThreeWaiting();

    // The live parlour beside it, with the same three receipts waiting.
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    for (let i = 0; i < 3; i++) await receiptFor(ownerA, member.id);

    const limits = { config, dailyLimit: 20, trialDailyLimit: 2 };
    const trial = await sendWaitingDemonstrations(ownerT, { ...limits, fetchImpl: fakeBulkSms().fetchImpl });
    const live = await sendWaitingDemonstrations(ownerA, { ...limits, fetchImpl: fakeBulkSms().fetchImpl });

    assert.deepEqual([trial.sent, trial.overLimit], [2, 1], "the trial stops at its own two");
    assert.deepEqual([live.sent, live.overLimit], [3, 0], "a parlour that is not a trial keeps the larger number");
    assert.deepEqual((await messages(ownerT)).map((row) => row.status).sort(), ["SENT", "SENT", "WAITING"]);
  });

  it("a trial's own number cannot be left out to give a trial the showcase's", async () => {
    await trialWithThreeWaiting();

    await assert.rejects(
      () =>
        withActor(ownerT, purpose, (dal) =>
          // @ts-expect-error The trial's number is required: this is the call
          // a caller who forgot it would make, and tsc fails if it compiles.
          dal.messages.takeDemonstrationSms(20),
        ),
      /given for a trial and for any other parlour/,
    );
    await assert.rejects(
      () => withActor(ownerT, purpose, (dal) => dal.messages.takeDemonstrationSms(20, Number.NaN)),
      /whole number of messages a day/,
    );
    assert.deepEqual(
      (await messages(ownerT)).map((row) => row.status),
      ["WAITING", "WAITING", "WAITING"],
      "nothing was taken to send",
    );
  });
});

describe("sending again is a person's decision", () => {
  it("sends a refused message again once somebody asks, and not before", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    await sendWaitingDemonstrations(ownerA, {
      config,
      fetchImpl: fakeBulkSms(() => ({ status: 403, body: { detail: "You do not have enough credits" } })).fetchImpl,
    });
    const bulk = fakeBulkSms();
    await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl });
    assert.deepEqual(bulk.sentTo, [], "a failure is not retried by the sender");

    const [failed] = await messages(ownerA);
    await withActor(ownerA, purpose, (dal) => dal.messages.retrySms(failed.id));
    await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl });

    assert.deepEqual(bulk.sentTo, ["27821230001"]);
    assert.equal((await messages(ownerA))[0].status, "SENT");
  });

  it("refuses to send again a message BulkSMS accepted", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    await sendWaitingDemonstrations(ownerA, { config, fetchImpl: fakeBulkSms().fetchImpl });
    const [sent] = await messages(ownerA);
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.messages.retrySms(sent.id)),
      /never accepted/,
    );
  });
});

describe("a message to a member never leaves", () => {
  it("is not taken by the sender", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await withActor(ownerA, purpose, (dal) =>
      dal.unaudited.memberMessage.create({
        data: {
          tenantId: TENANT_A.id,
          memberId: member.id,
          kind: "MISSED_PREMIUM",
          period: PERIOD,
          channel: "SMS",
          toPhone: "+27825550148",
          body: "A reminder to a real member",
          status: "WAITING",
          demonstration: false,
        },
      }),
    );
    const bulk = fakeBulkSms();

    await sendWaitingDemonstrations(ownerA, { config, fetchImpl: bulk.fetchImpl });

    assert.deepEqual(bulk.sentTo, []);
  });

  it("cannot be marked as sending or sent in the database, whatever the application says", async () => {
    const { member } = await demonstrationWith(ownerA, "A", []);
    const row = await withActor(ownerA, purpose, (dal) =>
      dal.unaudited.memberMessage.create({
        data: {
          tenantId: TENANT_A.id,
          memberId: member.id,
          kind: "MISSED_PREMIUM",
          period: PERIOD,
          channel: "SMS",
          toPhone: "+27825550148",
          body: "A reminder to a real member",
          status: "WAITING",
          demonstration: false,
        },
      }),
    );
    for (const data of [
      { status: "SENDING" as const },
      { status: "SENT" as const, providerMessageId: "1" },
      { status: "DELIVERED" as const, providerMessageId: "1" },
    ]) {
      await assert.rejects(
        () => withActor(ownerA, purpose, (dal) => dal.unaudited.memberMessage.update({ where: { id: row.id }, data })),
        // Since 17 November a receipt may leave; a reminder still may not.
        /MemberMessage_only_demonstrations_and_receipts_leave/,
      );
    }
  });

  it("cannot be marked sent without the provider's id, so every 'sent' can be looked up", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    const [row] = await messages(ownerA);
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.unaudited.memberMessage.update({ where: { id: row.id }, data: { status: "SENT" } }),
        ),
      /MemberMessage_sent_has_provider_id/,
    );
  });
});

describe("asking BulkSMS what became of a message", () => {
  it("marks a delivered message delivered, and a failed one failed with the reason", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    await receiptFor(ownerA, member.id);
    await sendWaitingDemonstrations(ownerA, { config, fetchImpl: fakeBulkSms().fetchImpl });

    const asked: string[] = [];
    const statusOf = (async (url: string | URL | Request) => {
      const id = String(url).split("/").pop() ?? "";
      asked.push(id);
      const status = id === "1000" ? { type: "DELIVERED" } : { type: "FAILED", subtype: "EXPIRED" };
      return new Response(JSON.stringify({ id, status }), { status: 200 });
    }) as Fetch;

    const result = await checkDemonstrationDelivery(ownerA, { config, fetchImpl: statusOf });

    assert.deepEqual(result, { checked: 2, delivered: 1, failed: 1 });
    assert.deepEqual(asked.sort(), ["1000", "1001"]);
    const rows = await messages(ownerA);
    const delivered = rows.find((row) => row.providerMessageId === "1000");
    const failed = rows.find((row) => row.providerMessageId === "1001");
    assert.equal(delivered?.status, "DELIVERED");
    assert.ok(delivered?.deliveredAt);
    assert.equal(failed?.status, "FAILED");
    assert.match(failed?.reason ?? "", /phone was off/);
  });

  it("leaves a message sent when BulkSMS has no answer, and notes that it asked", async () => {
    const { member } = await demonstrationWith(ownerA, "A", [{ name: "Worker One", phone: "0821230001", channel: "SMS" }]);
    await receiptFor(ownerA, member.id);
    await sendWaitingDemonstrations(ownerA, { config, fetchImpl: fakeBulkSms().fetchImpl });
    const silent = (async () => new Response("{}", { status: 503 })) as Fetch;

    await checkDemonstrationDelivery(ownerA, { config, fetchImpl: silent });

    const [row] = await messages(ownerA);
    assert.equal(row.status, "SENT");
    assert.ok(row.statusCheckedAt);
  });
});
