/**
 * A missed month in the member's own app (owner's request, 16 November
 * 2026), through the data layer and the database's guards together. What
 * these prove: a reminder goes only into an open member app, only to a
 * member with a phone set up who owes a month that has ended, once per
 * month, never to a family held for a person, never wakes a phone, and the
 * words are the parlour's approved reminder less its reply sentence.
 *
 *   npx tsx --test src/lib/db/member-missed-in-app.test.ts
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { withMember } from "./member-dal";
import { appReminderBody, messageValues, renderMessage, SUGGESTED_WORDING } from "@/lib/member-messages";
import { parlourDayOf } from "@/lib/parlour-time";
import { previousPremiumPeriod } from "@/lib/book-position";
import {
  TENANT_A,
  MEMBER_A,
  MEMBER_A2,
  CASE_A,
  USER_A,
  asOperator,
  clearFixtures,
  closeAdminPool,
  addFixtureMember,
  enrolFixturePhone,
  openMemberApp,
  seedTwoTenants,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const office = { purpose: "test: place last month's reminder in members' apps", route: "/messages" };
const inspect = { purpose: "test harness inspecting the member's app" };

const THIS_MONTH = parlourDayOf(new Date()).slice(0, 7);
const LAST_MONTH = previousPremiumPeriod(THIS_MONTH) as string;

let undo: (() => Promise<void>) | undefined;

async function saveReminderWording(body: string = SUGGESTED_WORDING.MISSED_PREMIUM): Promise<void> {
  await withActor(ownerA, office, (dal) => dal.messages.saveTemplate("MISSED_PREMIUM", body));
}

async function preview(period = LAST_MONTH) {
  return withActor(ownerA, office, (dal) => dal.messages.appReminders(period));
}

async function place(period = LAST_MONTH) {
  return withActor(ownerA, office, (dal) => dal.messages.placeRemindersInApp(period));
}

async function appMessages() {
  return withActor(ownerA, inspect, (dal) =>
    dal.unaudited.memberMessage.findMany({ where: { channel: "APP" }, orderBy: { createdAt: "asc" } }),
  );
}

async function inboxItems() {
  return withActor(ownerA, inspect, (dal) => dal.unaudited.memberInboxItem.findMany());
}

before(async () => {
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
  // On cover, and a member since well before last month, so last month is owed.
  await asOperator(TENANT_A.id, (q) =>
    q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000, "createdAt" = '2026-01-01' WHERE "id" = $1`, [MEMBER_A]),
  );
  undo = await openMemberApp(TENANT_A.id);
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

describe("a missed month in the member's own app", () => {
  it("places the parlour's reminder, less its reply sentence, in the app of a member with a phone who owes last month", async () => {
    await saveReminderWording();
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);

    const seen = await preview();
    assert.equal(seen.refused, null);
    assert.deepEqual(
      seen.lines.map((line) => [line.memberId, line.outcome, line.owedCents]),
      [[MEMBER_A, "PLACE", 15_000]],
    );
    assert.equal(await inboxItems().then((items) => items.length), 0, "the preview writes nothing");

    assert.deepEqual(await place(), { placed: 1, held: 0, already: 0 });

    const [message] = await appMessages();
    assert.equal(message.kind, "MISSED_PREMIUM");
    assert.equal(message.status, "WAITING");
    assert.equal(message.premiumEventId, null);
    const expected = renderMessage(
      appReminderBody(SUGGESTED_WORDING.MISSED_PREMIUM),
      messageValues({
        memberName: "Thandi Mokoena",
        period: LAST_MONTH,
        amountCents: 15_000,
        parlourName: TENANT_A.name,
        howToPay: null,
      }),
    );
    assert.equal(message.body, expected);
    assert.doesNotMatch(message.body, /reply|STOP/i);

    const { items } = await withMember(phone, inspect, (dal) => dal.inbox());
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, "MISSED_PREMIUM");
    assert.equal(items[0].body, expected);
    assert.equal(items[0].paidAfter, false);
  });

  it("never wakes a phone for it", async () => {
    await saveReminderWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await place();
    const attempts = await withActor(ownerA, inspect, (dal) => dal.unaudited.memberPushAttempt.count());
    assert.equal(attempts, 0);
  });

  it("places it once a month: a second press finds it already there", async () => {
    await saveReminderWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await place();
    assert.deepEqual(
      (await preview()).lines.map((line) => line.outcome),
      ["ALREADY"],
    );
    assert.deepEqual(await place(), { placed: 0, held: 0, already: 1 });
    assert.equal((await inboxItems()).length, 1);
  });

  it("leaves out a member with no phone set up, and one who paid", async () => {
    await saveReminderWording();
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lerato Dube" });
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000, "createdAt" = '2026-01-01' WHERE "id" = $1`, [MEMBER_A2]),
    );
    // MEMBER_A2 owes the month but has no phone; MEMBER_A has a phone and paid.
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await withActor(ownerA, office, (dal) =>
      dal.members.recordPremium(MEMBER_A, { kind: "RECEIVED", amountCents: 15_000, period: LAST_MONTH, method: "CASH" }),
    );
    assert.deepEqual((await preview()).lines, []);
    assert.deepEqual(await place(), { placed: 0, held: 0, already: 0 });
  });

  it("holds a family with a funeral open, records why, and places nothing in their app", async () => {
    await saveReminderWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await withActor(ownerA, office, (dal) => dal.cases.linkMember(CASE_A, "A-0001"));

    const [line] = (await preview()).lines;
    assert.equal(line.outcome === "HELD" ? line.reason : line.outcome, "CASE_OPEN");
    assert.deepEqual(await place(), { placed: 0, held: 1, already: 0 });

    const [message] = await appMessages();
    assert.equal(message.status, "HELD");
    assert.equal(message.reason, "CASE_OPEN");
    assert.equal((await inboxItems()).length, 0);
  });

  it("holds wording the app does not say, even with the reply sentence taken out", async () => {
    await saveReminderWording("{parlour}: {name}, {month} is not paid and your cover has lapsed.");
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const [line] = (await preview()).lines;
    assert.equal(line.outcome === "HELD" ? line.reason : line.outcome, "WORDING");
    await place();
    assert.equal((await inboxItems()).length, 0);
  });

  it("says under the reminder when a payment for the month is recorded later, without changing it", async () => {
    await saveReminderWording();
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await place();
    await withActor(ownerA, office, (dal) =>
      dal.members.recordPremium(MEMBER_A, { kind: "RECEIVED", amountCents: 15_000, period: LAST_MONTH, method: "CASH" }),
    );
    const [item] = (await withMember(phone, inspect, (dal) => dal.inbox())).items.filter(
      (entry) => entry.kind === "MISSED_PREMIUM",
    );
    assert.equal(item.paidAfter, true);
    assert.match(item.body, /have not received/);
  });

  it("refuses the month still running, and a parlour whose app is closed", async () => {
    await saveReminderWording();
    await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    assert.match((await preview(THIS_MONTH)).refused ?? "", /only once it has ended/);
    await assert.rejects(place(THIS_MONTH), /only once it has ended/);
    await undo?.();
    undo = undefined;
    assert.match((await preview()).refused ?? "", /open only in a demonstration or trial parlour/);
    await assert.rejects(place(), /open only in a demonstration or trial parlour/);
  });
});

describe("the database, without the data layer", () => {
  // As the application, unrecorded: what a slip in src/lib/db/dal/ would send.
  const asApp = <T,>(fn: Parameters<typeof withActor<T>>[2]) => withActor(ownerA, inspect, (dal) => fn(dal));
  const appReminder = (period: string, extra: Record<string, unknown> = {}) =>
    asApp((dal) =>
      dal.unaudited.memberMessage.create({
        data: {
          tenantId: TENANT_A.id,
          memberId: MEMBER_A,
          kind: "MISSED_PREMIUM",
          period,
          channel: "APP",
          toPhone: null,
          body: "A reminder for a test.",
          status: "WAITING",
          demonstration: false,
          ...extra,
        },
      }),
    );

  it("refuses a reminder in the app for a month that has not ended", async () => {
    await assert.rejects(appReminder(THIS_MONTH), /A month is missed only once it has ended/);
  });

  it("refuses a second reminder in the app for the same member and month, held or not", async () => {
    await appReminder(LAST_MONTH);
    await assert.rejects(appReminder(LAST_MONTH, { status: "HELD", reason: "CASE_OPEN" }), /one_reminder_per_month/);
  });

  it("refuses a reminder in the app that names a premium", async () => {
    const premium = await withActor(ownerA, office, (dal) =>
      dal.members.recordPremium(MEMBER_A, { kind: "RECEIVED", amountCents: 100, period: LAST_MONTH, method: "CASH" }),
    );
    await assert.rejects(appReminder(LAST_MONTH, { premiumEventId: premium.id }), /app_is_a_receipt_or_reminder/);
  });
});
