/**
 * A recorded premium's receipt, placed in the member's own app, through the
 * data layer and the database's guards together. What these prove is where
 * a receipt may go: only into an open member app, only for a member with a
 * phone set up, only from wording a person approved, never for a family
 * held for a person, and never at the cost of the premium itself.
 *
 *   npx tsx --test src/lib/db/member-inbox.test.ts
 *
 * Each test starts from a fresh pair of parlours with parlour A's member
 * app open (a DEMO parlour, messages in demonstration mode), and puts the
 * parlour back as it found it afterwards.
 */
import { describe, it, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { withMember } from "./member-dal";
import { appPushLine, messageValues, renderMessage, SUGGESTED_WORDING } from "@/lib/member-messages";
import { deliverQuietly, deliverToPhones, placeReceiptQuietly } from "@/lib/push/deliver";
import { fakePushService, testPhone, testPushConfig } from "@/lib/push/push-test-support";
import {
  TENANT_A,
  TENANT_B,
  FIXTURE_KEY_ID,
  MEMBER_A,
  CASE_A,
  USER_A,
  asOperator,
  clearFixtures,
  closeAdminPool,
  MEMBER_A2,
  addFixtureInformant,
  addFixtureMember,
  allowFixtureNotifications,
  enrolFixturePhone,
  openMemberApp,
  recordFixtureAttempt,
  seedTwoTenants,
  setMessageMode,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const office = { purpose: "test: record a premium and place its receipt", route: "/book" };
const inspect = { purpose: "test harness inspecting the member's app" };

const PERIOD = "2026-09";
const RECEIVED = { kind: "RECEIVED" as const, amountCents: 15_000, period: PERIOD, method: "CASH" as const };

let undo: (() => Promise<void>) | undefined;

async function saveWording(body: string = SUGGESTED_WORDING.PREMIUM_RECEIVED): Promise<void> {
  await withActor(ownerA, office, (dal) => dal.messages.saveTemplate("PREMIUM_RECEIVED", body));
}

async function recordPremium(
  memberId = MEMBER_A,
  input: { kind?: "RECEIVED" | "REFUNDED"; amountCents?: number; period?: string } = {},
) {
  return withActor(ownerA, office, (dal) => dal.members.recordPremium(memberId, { ...RECEIVED, ...input }));
}

async function place(premiumEventId: string) {
  return withActor(ownerA, office, (dal) => dal.messages.placeReceiptInApp(premiumEventId));
}

/** Every message about a premium, whichever way it went. */
async function messagesFor(premiumEventId: string) {
  return withActor(ownerA, inspect, (dal) =>
    dal.unaudited.memberMessage.findMany({ where: { premiumEventId }, orderBy: { createdAt: "asc" } }),
  );
}

async function appMessages() {
  return withActor(ownerA, inspect, (dal) => dal.unaudited.memberMessage.findMany({ where: { channel: "APP" } }));
}

async function inboxItems() {
  return withActor(ownerA, inspect, (dal) => dal.unaudited.memberInboxItem.findMany());
}

/** What the suggested receipt reads as for parlour A's member, rendered the way the office renders it. */
function suggestedReceipt(memberName = "Thandi Mokoena"): string {
  return renderMessage(
    SUGGESTED_WORDING.PREMIUM_RECEIVED,
    messageValues({
      memberName,
      period: PERIOD,
      amountCents: RECEIVED.amountCents,
      parlourName: TENANT_A.name,
      howToPay: null,
    }),
  );
}

before(async () => {
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
  // On cover: a member paying nothing is held as NOT_ON_COVER, which is a
  // test of its own below.
  await asOperator(TENANT_A.id, (q) =>
    q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000 WHERE "id" = $1`, [MEMBER_A]),
  );
  undo = await openMemberApp(TENANT_A.id);
});

afterEach(async () => {
  await undo?.();
  undo = undefined;
  mock.restoreAll();
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("a receipt in the member's own app", () => {
  it("places a receipt in the member's app when a premium is recorded in a demonstration parlour", async () => {
    await saveWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const premium = await recordPremium();

    const outcome = await place(premium.id);

    assert.equal(outcome.outcome, "PLACED");
    const [message] = await messagesFor(premium.id);
    assert.equal(message.channel, "APP");
    assert.equal(message.status, "WAITING");
    assert.equal(message.toPhone, null);
    assert.equal(message.demonstration, false);
    assert.equal(message.premiumEventId, premium.id);
    const [item] = await inboxItems();
    assert.equal(item.messageId, message.id);
    assert.equal(item.body, message.body);
    assert.equal(message.body, suggestedReceipt());
    const trail = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.auditLog.findMany({ where: { action: "CREATE", entity: "MemberInboxItem", entityId: item.id } }),
    );
    assert.equal(trail.length, 1);
    assert.equal(trail[0].actorId, USER_A.id, "the person who recorded the premium placed it");
  });

  it("places it beside the stand-in's demonstration SMS for the same premium", async () => {
    await saveWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await withActor(ownerA, office, (dal) =>
      dal.messages.addStandIn({ name: "Worker One", phone: "0821230001", channel: "SMS", agreed: true }),
    );
    const premium = await recordPremium();

    assert.equal((await place(premium.id)).outcome, "PLACED");

    const rows = await messagesFor(premium.id);
    assert.deepEqual(rows.map((row) => row.channel).sort(), ["APP", "SMS"]);
    assert.equal(rows.find((row) => row.channel === "SMS")?.demonstration, true);
  });

  it("places a receipt once, however often it is asked, even at the same moment", async () => {
    await saveWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const premium = await recordPremium();

    const outcomes = await Promise.all([
      placeReceiptQuietly(ownerA, premium.id),
      placeReceiptQuietly(ownerA, premium.id),
    ]);

    assert.deepEqual(outcomes.map((placed) => placed?.outcome).sort(), ["ALREADY", "PLACED"]);
    assert.equal((await appMessages()).length, 1);
    assert.equal((await inboxItems()).length, 1);
    // And asked again later, plainly.
    assert.deepEqual(await place(premium.id), { outcome: "ALREADY" });
  });

  it("places nothing for a refund", async () => {
    await saveWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await recordPremium();
    const refund = await recordPremium(MEMBER_A, { kind: "REFUNDED", amountCents: 5_000 });

    assert.deepEqual(await place(refund.id), { outcome: "NOT_A_RECEIPT" });
    assert.equal((await appMessages()).length, 0);
  });

  it("places nothing for a member with no phone set up", async () => {
    await saveWording();
    const premium = await recordPremium();

    assert.deepEqual(await place(premium.id), { outcome: "NO_PHONE" });
    assert.equal((await appMessages()).length, 0);
  });

  it("places nothing before somebody approved the receipt's wording", async () => {
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const premium = await recordPremium();

    assert.deepEqual(await place(premium.id), { outcome: "NO_TEMPLATE" });
    assert.equal((await appMessages()).length, 0);
  });

  it("places nothing in a LIVE parlour, or in a demo parlour with messages off", async () => {
    await saveWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const premium = await recordPremium();

    await setTenantKind(TENANT_A.id, "LIVE");
    assert.deepEqual(await place(premium.id), { outcome: "CLOSED" });

    await setTenantKind(TENANT_A.id, "DEMO");
    await setMessageMode(TENANT_A.id, "OFF");
    assert.deepEqual(await place(premium.id), { outcome: "CLOSED" });

    assert.equal((await appMessages()).length, 0);
    assert.equal((await inboxItems()).length, 0);
  });
});

describe("a receipt held for a person", () => {
  it("holds a family whose funeral case is open, and places nothing for them", async () => {
    await saveWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await withActor(ownerA, office, (dal) => dal.cases.linkMember(CASE_A, "A-0001"));
    const premium = await recordPremium();

    const outcome = await place(premium.id);

    assert.equal(outcome.outcome, "HELD");
    assert.equal(outcome.outcome === "HELD" ? outcome.reason : null, "CASE_OPEN");
    const [message] = await appMessages();
    assert.equal(message.status, "HELD");
    assert.equal(message.reason, "CASE_OPEN");
    assert.equal((await inboxItems()).length, 0);
  });

  it("holds a member arranging a funeral as the informant the office linked, and places nothing for them", async () => {
    await saveWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    // A sibling's funeral, not on the member's cover: only the informant is linked.
    await addFixtureInformant(TENANT_A.id, CASE_A, { name: "Thandi Mokoena" });
    await withActor(ownerA, office, (dal) => dal.cases.linkInformant(CASE_A, "A-0001"));
    const premium = await recordPremium();

    const outcome = await place(premium.id);

    assert.equal(outcome.outcome === "HELD" ? outcome.reason : outcome.outcome, "CASE_OPEN");
    const [message] = await appMessages();
    assert.equal(message.status, "HELD");
    assert.equal(message.reason, "CASE_OPEN");
    assert.equal((await inboxItems()).length, 0);
  });

  it("holds a member who asked for messages to stop, and one who is not on cover", async () => {
    await saveWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await withActor(ownerA, office, (dal) => dal.members.stopMessages(MEMBER_A));
    const stopped = await place((await recordPremium()).id);
    assert.equal(stopped.outcome === "HELD" ? stopped.reason : stopped.outcome, "STOPPED");

    await withActor(ownerA, office, (dal) => dal.members.resumeMessages(MEMBER_A));
    await asOperator(TENANT_A.id, (q) => q(`UPDATE "Member" SET "monthlyPremiumCents" = 0 WHERE "id" = $1`, [MEMBER_A]));
    const notOnCover = await place((await recordPremium(MEMBER_A, { period: "2026-10" })).id);
    assert.equal(notOnCover.outcome === "HELD" ? notOnCover.reason : notOnCover.outcome, "NOT_ON_COVER");

    assert.equal((await inboxItems()).length, 0);
  });

  it("holds wording a member's app does not say", async () => {
    await saveWording("{parlour}: {name}, we received {amount}. Reply STOP to stop.");
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const premium = await recordPremium();

    const outcome = await place(premium.id);

    assert.equal(outcome.outcome === "HELD" ? outcome.reason : outcome.outcome, "WORDING");
    assert.equal((await inboxItems()).length, 0);
  });

  it("places a receipt for a member named Buyisiwe Mbuyisa", async () => {
    // "Buy" sits inside both names. The wording rules read the parlour's
    // template, never a member's name, so nothing here is held for it.
    await saveWording();
    const member = await withActor(ownerA, office, (dal) =>
      dal.members.create({ membershipNo: "A-0100", fullName: "Buyisiwe Mbuyisa", monthlyPremiumCents: 15_000 }),
    );
    await enrolFixturePhone(TENANT_A.id, member.id);
    const premium = await recordPremium(member.id);

    const outcome = await place(premium.id);

    assert.equal(outcome.outcome, "PLACED");
    const [item] = await inboxItems();
    assert.match(item.body, /Buyisiwe Mbuyisa/);
    assert.equal(item.body, suggestedReceipt("Buyisiwe Mbuyisa"));
  });
});

describe("the premium, whatever becomes of its receipt", () => {
  it("never lets placing a receipt fail the premium that was recorded", async () => {
    await saveWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const premium = await recordPremium();
    const logged = mock.method(console, "error", () => {});

    const outcome = await placeReceiptQuietly(ownerA, "not-a-uuid");

    assert.equal(outcome, null);
    const kept = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.premiumEvent.findUnique({ where: { id: premium.id } }),
    );
    assert.ok(kept, "the premium recorded before it is still on the book");
    assert.equal(logged.mock.callCount(), 1);
    // The log line carries what can be said about a database error without
    // quoting it: a refused row can hold a push address or a member's words.
    const detail = logged.mock.calls[0].arguments[1] as Record<string, unknown>;
    for (const key of Object.keys(detail)) {
      assert.ok(["stage", "code", "constraint", "serviceHost"].includes(key), key);
    }
    assert.equal(detail.stage, "place");
  });
});

describe("the member's own inbox", () => {
  const reads = { purpose: "test: member reads their messages", route: "/my/inbox" };

  it("shows the member what was placed for them, word for word and newest first, and nobody else's", async () => {
    await saveWording();
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lindiwe Mahlangu" });
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000 WHERE "id" = $1`, [MEMBER_A2]),
    );
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await enrolFixturePhone(TENANT_A.id, MEMBER_A2);
    const september = await place((await recordPremium()).id);
    const october = await place((await recordPremium(MEMBER_A, { period: "2026-10" })).id);
    await place((await recordPremium(MEMBER_A2)).id);

    const inbox = await withMember(phone, reads, (dal) => dal.inbox());
    const cover = await withMember(phone, reads, (dal) => dal.cover());

    const placed = [october, september].map((outcome) => (outcome.outcome === "PLACED" ? outcome.inboxItemId : null));
    assert.deepEqual(
      inbox.items.map((item) => item.id),
      placed,
      "both of theirs, the later first, and not the other member's",
    );
    assert.equal(inbox.items[1].body, suggestedReceipt());
    assert.equal(cover?.messages.count, 2);
    assert.equal(cover?.messages.newestAt?.getTime(), inbox.items[0].placedAt.getTime());
    const trail = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.auditLog.findMany({ where: { action: "READ", entity: "MemberInboxItem" } }),
    );
    assert.equal(trail.length, 1);
    assert.equal(trail[0].actorMemberId, MEMBER_A, "read as the member, on their own phone");
    assert.equal(trail[0].actorId, null);
  });

  it("says under a receipt that the month was refunded afterwards, and leaves the receipt as it was", async () => {
    await saveWording();
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await place((await recordPremium()).id);
    await recordPremium(MEMBER_A, { kind: "REFUNDED", amountCents: 5_000 });

    const [item] = (await withMember(phone, reads, (dal) => dal.inbox())).items;

    assert.equal(item.refundedAfter, true);
    assert.equal(item.body, suggestedReceipt(), "the words the member was shown are not rewritten");
  });
});

describe("what the office reads about the member's app", () => {
  it("tells the office whether the phone allows notifications, and turns them off in the office's name", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await allowFixtureNotifications(phone);

    const before = await withActor(ownerA, office, (dal) => dal.memberApp.status(MEMBER_A));
    assert.equal(before.notifications?.endedAt, null, "allowed and not ended");

    const turnedOff = await withActor(ownerA, office, (dal) => dal.memberApp.endNotifications(MEMBER_A));
    const after = await withActor(ownerA, office, (dal) => dal.memberApp.status(MEMBER_A));

    assert.deepEqual(turnedOff, { ended: 1 });
    assert.equal(after.notifications?.endedReason, "OFFICE_ENDED");
    assert.equal(after.notifications?.endedBy, USER_A.name);
    assert.ok(after.phone, "the phone is still set up: only the waking stopped");
    const [permission] = await withActor(ownerA, inspect, (dal) => dal.unaudited.memberPushSubscription.findMany());
    assert.equal(permission.endpoint, null, "the address goes when the permission does");
    const trail = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.auditLog.findMany({ where: { action: "UPDATE", entity: "MemberPushSubscription" } }),
    );
    assert.equal(trail.length, 1);
    assert.equal(trail[0].actorId, USER_A.id);
  });

  it("shows on the message record what became of waking the phone for a placed receipt", async () => {
    await saveWording();
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const permission = await allowFixtureNotifications(phone);
    const placed = await place((await recordPremium()).id);
    assert.equal(placed.outcome, "PLACED");
    if (placed.outcome !== "PLACED") return;
    await recordFixtureAttempt(TENANT_A.id, MEMBER_A, permission, placed.inboxItemId);

    const [row] = await withActor(ownerA, office, (dal) => dal.messages.forMember(MEMBER_A));

    assert.equal(row.inboxItem?.id, placed.inboxItemId);
    assert.equal(
      appPushLine(row.inboxItem?.attempts[0] ?? null, true),
      " No notification: it was placed after 20:00 or before 07:00.",
    );
  });

  it("counts the phones that allow notifications, once a permission past its time has ended", async () => {
    const lasting = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await allowFixtureNotifications(lasting);
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lindiwe Mahlangu" });
    // A phone whose own enrolment ends in a moment: its permission is cut
    // to the phone's end by the database, and runs out with it.
    const brief = await enrolFixturePhone(TENANT_A.id, MEMBER_A2, { deviceExpiresAt: new Date(Date.now() + 1_500) });
    const briefPermission = await allowFixtureNotifications(brief);
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    const setup = await withActor(ownerA, office, (dal) => dal.messages.setup());

    assert.equal(setup.appOpen, true);
    assert.deepEqual(setup.appPermissions, { live: 1 });
    const ended = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.memberPushSubscription.findUniqueOrThrow({ where: { id: briefPermission } }),
    );
    assert.equal(ended.endedReason, "EXPIRED");
    assert.equal(ended.endpoint, null, "no address is kept for a phone nobody may wake");
  });
});

describe("waking the member's phone for a placed receipt", () => {
  const config = () => ({ ...testPushConfig(), keyId: FIXTURE_KEY_ID });
  const allDay = { from: 0, to: 24 };

  it("a notification about a demo member goes only to a phone that enrolled in that demo parlour and allowed it", async () => {
    await saveWording();
    // X allowed. Y, in the same parlour, has a phone and did not allow.
    const x = testPhone();
    await allowFixtureNotifications(await enrolFixturePhone(TENANT_A.id, MEMBER_A), { endpoint: x.endpoint, ...x.keys });
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lindiwe Mahlangu" });
    await enrolFixturePhone(TENANT_A.id, MEMBER_A2);
    // Another demo parlour has a member with X's membership number, and
    // their phone allowed notifications too.
    const undoB = await openMemberApp(TENANT_B.id);
    try {
      const namesake = "2222aaa1-2222-4222-8222-222222222222";
      await addFixtureMember(TENANT_B.id, { id: namesake, no: "A-0001", name: "Thandi Mokoena" });
      const elsewhere = testPhone();
      await allowFixtureNotifications(await enrolFixturePhone(TENANT_B.id, namesake), {
        endpoint: elsewhere.endpoint,
        ...elsewhere.keys,
      });
      const placed = await place((await recordPremium()).id);
      assert.equal(placed.outcome, "PLACED");
      if (placed.outcome !== "PLACED") return;
      const service = fakePushService();

      await deliverToPhones(ownerA, placed.inboxItemId, { config: config(), fetchImpl: service.fetchImpl, hours: allDay });

      assert.deepEqual(
        service.received.map((request) => request.endpoint),
        [x.endpoint],
      );
    } finally {
      await undoB();
    }
  });

  it("records the premium whatever the push service does", async () => {
    await saveWording();
    const x = testPhone();
    await allowFixtureNotifications(await enrolFixturePhone(TENANT_A.id, MEMBER_A), { endpoint: x.endpoint, ...x.keys });
    const premium = await recordPremium();
    const placed = await place(premium.id);
    if (placed.outcome !== "PLACED") assert.fail(`not placed: ${placed.outcome}`);
    mock.method(console, "error", () => {});
    const broken = fakePushService(() => {
      throw new Error("the network fell over");
    });

    const outcome = await deliverQuietly(ownerA, placed.inboxItemId, {
      config: config(),
      fetchImpl: broken.fetchImpl,
      hours: allDay,
    });

    assert.equal(outcome?.unknown, 1);
    const kept = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.premiumEvent.findUnique({ where: { id: premium.id } }),
    );
    assert.ok(kept, "the premium stands");
  });
});
