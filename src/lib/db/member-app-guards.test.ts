/**
 * The member app's inbox and notifications, refused by the database itself
 * (migration 20261008090100). Every test here is a write the application is
 * not supposed to make, made anyway, and the trigger, constraint or missing
 * grant that stops it.
 *
 *   npx tsx --test src/lib/db/member-app-guards.test.ts
 *
 * The writes go through dal.unaudited, as app_user, the way a mistake in
 * src/lib/db/dal/ would reach the database, and through the operator where the rule
 * binds the operator too. Each refused row breaks one rule and no other, so
 * a test cannot pass on the wrong refusal.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import type { TenantClient } from "./tenant-context";
import type { MemberPrincipal } from "./member";
import { withMemberCookiesForTests } from "./member";
import { endPermissions } from "./push-permissions";
import { enrolWithCode, signInWithPin } from "@/lib/auth/member-login";
import { GUARD_SENTENCES, isGuardRefusal } from "@/lib/push/deliver";
import { SUGGESTED_WORDING } from "@/lib/member-messages";
import {
  TENANT_A,
  TENANT_B,
  MEMBER_A,
  MEMBER_B,
  CASE_A,
  USER_A,
  USER_B,
  FIXTURE_KEY_ID,
  addFixtureInformant,
  allowFixtureNotifications,
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  enrolFixturePhone,
  fixturePushAddress,
  openMemberApp,
  placeFixtureReceipt,
  saveFixtureTemplate,
  seedTwoTenants,
  setMessageMode,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const purpose = { purpose: "test the member app's guards", route: "/book" };
const office = { purpose: "test: give a member their cover on their phone", route: "/book" };

const PERIOD = "2026-09";
const BODY = "Test Parlour A: Thandi Mokoena, we received R 150,00 for September 2026. Thank you.";
const PIN = "482915";
const OTHER_PIN = "739104";

let app: Pool;
let template: { id: string; approvedAt: Date; sha256: string };

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** As the application, unrecorded: what a slip in src/lib/db/dal/ would send. */
function asApp<T>(fn: (tx: TenantClient) => Promise<T>, actor: Actor = ownerA): Promise<T> {
  return withActor(actor, purpose, (dal) => fn(dal.unaudited));
}

/** The SQLSTATE a refusal carries, whether it came through Prisma or pg. */
function sqlState(error: unknown): string | undefined {
  const e = error as { code?: string; meta?: { driverAdapterError?: { cause?: { originalCode?: string } } } };
  return e.meta?.driverAdapterError?.cause?.originalCode ?? e.code;
}

async function refusedWith(run: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.equal(sqlState(error), code);
    return true;
  });
}

/** A refusal by one of the guard's own sentences, which the application listens for. */
async function guardRefuses(run: Promise<unknown>, sentence: RegExp): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.match((error as Error).message, sentence);
    assert.ok(isGuardRefusal(error), "the application would not know this refusal for what it is");
    return true;
  });
}

async function premium(memberId = MEMBER_A, actor: Actor = ownerA): Promise<string> {
  const row = await asApp(
    (tx) =>
      tx.premiumEvent.create({
        data: { tenantId: actor.tenantId, memberId, kind: "RECEIVED", amountCents: 15_000, period: PERIOD, method: "CASH" },
      }),
    actor,
  );
  return row.id;
}

type AppMessageData = Parameters<TenantClient["memberMessage"]["create"]>[0]["data"];

/** A receipt written for the member's app: everything right unless `overrides` says otherwise. */
async function appMessage(overrides: Partial<Record<string, unknown>> = {}): Promise<string> {
  const premiumEventId = await premium();
  const row = await asApp((tx) =>
    tx.memberMessage.create({
      data: {
        tenantId: TENANT_A.id,
        memberId: MEMBER_A,
        kind: "PREMIUM_RECEIVED",
        period: PERIOD,
        channel: "APP",
        body: BODY,
        status: "WAITING",
        demonstration: false,
        premiumEventId,
        ...overrides,
      } as AppMessageData,
    }),
  );
  return row.id;
}

type InboxData = Parameters<TenantClient["memberInboxItem"]["create"]>[0]["data"];

function inboxItem(messageId: string, overrides: Partial<Record<string, unknown>> = {}) {
  return asApp((tx) =>
    tx.memberInboxItem.create({
      data: {
        tenantId: TENANT_A.id,
        memberId: MEMBER_A,
        messageId,
        kind: "PREMIUM_RECEIVED",
        period: PERIOD,
        body: BODY,
        templateId: template.id,
        templateApprovedAt: template.approvedAt,
        templateSha256: template.sha256,
        ...overrides,
      } as InboxData,
    }),
  );
}

function permission(phone: MemberPrincipal, overrides: { expiresAt?: Date } = {}, actor: Actor = ownerA) {
  const address = fixturePushAddress();
  return asApp(
    (tx) =>
      tx.memberPushSubscription.create({
        data: {
          tenantId: phone.tenantId,
          memberId: phone.memberId,
          deviceId: phone.deviceId,
          allowedInSessionId: phone.sessionId,
          ...address,
          serviceHost: "fcm.googleapis.com",
          vapidKeyId: FIXTURE_KEY_ID,
          consentText: "A test phone allowed notifications.",
          expiresAt: overrides.expiresAt ?? new Date(Date.now() + 12 * 3_600_000),
        },
      }),
    actor,
  );
}

function sending(subscriptionId: string, inboxItemId: string) {
  return asApp((tx) =>
    tx.memberPushAttempt.create({
      data: {
        tenantId: TENANT_A.id,
        memberId: MEMBER_A,
        subscriptionId,
        inboxItemId,
        status: "SENDING",
        createdByUserId: USER_A.id,
      },
    }),
  );
}

/** The family's funeral, linked to the member whose cover it is under, as the operator writes it. */
async function linkCase(caseId = CASE_A, memberId = MEMBER_A): Promise<void> {
  await asOperator(TENANT_A.id, (q) => q(`UPDATE "Case" SET "memberId" = $1 WHERE "id" = $2`, [memberId, caseId]));
}

/**
 * A funeral on nobody's cover of theirs that the member is arranging: the
 * case names no member, and a person in the office linked its informant to
 * them (Informant.memberId, migration 20261010090000). Returns the informant,
 * so a test can take the link off again.
 */
async function linkInformant(caseId = CASE_A, memberId = MEMBER_A): Promise<string> {
  const informantId = await addFixtureInformant(TENANT_A.id, caseId, { name: "Thandi Mokoena" });
  await asOperator(TENANT_A.id, (q) => q(`UPDATE "Informant" SET "memberId" = $1 WHERE "id" = $2`, [memberId, informantId]));
  return informantId;
}

async function unlinkInformant(informantId: string): Promise<void> {
  await asOperator(TENANT_A.id, (q) => q(`UPDATE "Informant" SET "memberId" = NULL WHERE "id" = $1`, [informantId]));
}

async function subscription(id: string) {
  return asApp((tx) => tx.memberPushSubscription.findUniqueOrThrow({ where: { id } }));
}

before(async () => {
  app = appPool();
});

beforeEach(async () => {
  // A fresh pair of parlours each time: several tests close the app or end
  // a phone, and clearFixtures takes the parlour itself, so nothing here
  // needs undoing.
  await seedTwoTenants();
  for (const [tenantId, memberId] of [
    [TENANT_A.id, MEMBER_A],
    [TENANT_B.id, MEMBER_B],
  ]) {
    await asOperator(tenantId, (q) => q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000 WHERE "id" = $1`, [memberId]));
  }
  await openMemberApp(TENANT_A.id);
  const saved = await saveFixtureTemplate(TENANT_A.id, "PREMIUM_RECEIVED", SUGGESTED_WORDING.PREMIUM_RECEIVED);
  template = { ...saved, sha256: sha256(SUGGESTED_WORDING.PREMIUM_RECEIVED) };
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await app.end();
  await disconnect();
});

describe("the member app's gate", () => {
  /**
   * One of each of the four writes, set up while the app is open, then
   * tried again once `close` has run. Each would have gone through before.
   */
  async function refusedOnceClosed(close: () => Promise<void>): Promise<void> {
    const placed = await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    const waiting = await appMessage();
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const another = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const allowed = await allowFixtureNotifications(phone);
    await close();

    await guardRefuses(appMessage(), /member app is closed/);
    await guardRefuses(inboxItem(waiting), /member app is closed/);
    await guardRefuses(permission(another), /member app is closed/);
    await guardRefuses(sending(allowed, placed.inboxItemId), /member app is closed/);
  }

  it("refuses an app message, an inbox item, a permission and a sending attempt in a LIVE parlour", async () => {
    await refusedOnceClosed(() => setTenantKind(TENANT_A.id, "LIVE"));
  });

  it("refuses all four in a demo parlour whose messages are off", async () => {
    await refusedOnceClosed(() => setMessageMode(TENANT_A.id, "OFF"));
  });
});

describe("a message in the member's app", () => {
  it("refuses an app message with a number, as a demonstration, or about anything but a receipt or a missed month", async () => {
    const standIn = await asApp((tx) =>
      tx.messageStandIn.create({
        data: { tenantId: TENANT_A.id, name: "Worker One", phone: "+27821230001", channel: "SMS" },
      }),
    );
    await assert.rejects(appMessage({ toPhone: "+27825550148" }), /MemberMessage_app_has_no_number/);
    await assert.rejects(
      appMessage({ demonstration: true, standInId: standIn.id }),
      /MemberMessage_app_is_never_a_demonstration/,
    );
    // A receipt names its premium; a missed-month reminder (16 November
    // 2026) names none. Neither may pass as the other.
    await assert.rejects(
      appMessage({ kind: "PREMIUM_RECEIVED", premiumEventId: null }),
      /MemberMessage_app_is_a_receipt_or_reminder/,
    );
    await assert.rejects(
      appMessage({ kind: "MISSED_PREMIUM" }),
      /MemberMessage_app_is_a_receipt_or_reminder/,
    );
    // And the same message, with nothing wrong, goes in.
    await appMessage();
  });

  it("refuses a waiting app message for a held family", async () => {
    await linkCase();
    await guardRefuses(appMessage(), /held for a person \(CASE_OPEN\)/);
    await appMessage({ status: "HELD", reason: "CASE_OPEN" });
  });

  it("refuses a waiting app message, and an inbox item, for a member arranging a funeral as the informant a person linked to them", async () => {
    // A receipt written before the link, waiting to be placed: the guard
    // on the inbox item asks the hold again when it is placed.
    const written = await appMessage();
    await linkInformant();
    await guardRefuses(appMessage(), /held for a person \(CASE_OPEN\)/);
    await guardRefuses(inboxItem(written), /This family is held for a person\. Nothing is placed in their app\./);
    await appMessage({ status: "HELD", reason: "CASE_OPEN" });
  });

  it("keeps a message's words, address and member as written, while its status still moves", async () => {
    const standIn = await asApp((tx) =>
      tx.messageStandIn.create({
        data: { tenantId: TENANT_A.id, name: "Worker One", phone: "+27821230001", channel: "SMS" },
      }),
    );
    const sms = await asApp((tx) =>
      tx.memberMessage.create({
        data: {
          tenantId: TENANT_A.id,
          memberId: MEMBER_A,
          kind: "MISSED_PREMIUM",
          period: PERIOD,
          channel: "SMS",
          toPhone: standIn.phone,
          body: "DEMONSTRATION. A reminder for a test.",
          status: "WAITING",
          demonstration: true,
          standInId: standIn.id,
        },
      }),
    );
    await guardRefuses(
      asApp((tx) => tx.memberMessage.update({ where: { id: sms.id }, data: { body: "DEMONSTRATION. Other words." } })),
      /never changed once written/,
    );
    const moved = await asApp((tx) =>
      tx.memberMessage.update({ where: { id: sms.id }, data: { status: "SENDING", sentAt: new Date() } }),
    );
    assert.equal(moved.status, "SENDING");
  });

  it("never changes an app message", async () => {
    const id = await appMessage();
    await guardRefuses(
      asApp((tx) => tx.memberMessage.update({ where: { id }, data: { reason: "Corrected." } })),
      /in a member's app is never changed/,
    );
  });
});

describe("an inbox item", () => {
  it("refuses an inbox item whose words differ from its message's", async () => {
    const id = await appMessage();
    await guardRefuses(inboxItem(id, { body: `${BODY} And something more.` }), /word for word/);
  });

  it("refuses an inbox item from wording that changed since", async () => {
    const id = await appMessage();
    await withActor(ownerA, purpose, (dal) =>
      dal.messages.saveTemplate("PREMIUM_RECEIVED", "{parlour}: {name}, we received {amount} for {month}."),
    );
    await guardRefuses(inboxItem(id), /as it stands now/);
  });

  it("never changes an inbox item: the application may not, and the operator is refused too", async () => {
    const placed = await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    await refusedWith(
      asApp((tx) => tx.memberInboxItem.update({ where: { id: placed.inboxItemId }, data: { body: "Other words." } })),
      "42501",
    );
    await assert.rejects(
      asOperator(TENANT_A.id, (q) =>
        q(`UPDATE "MemberInboxItem" SET "body" = 'Other words.' WHERE "id" = $1`, [placed.inboxItemId]),
      ),
      /inbox item is never changed/,
    );
  });

  it("lets nobody but the operator delete a message, an inbox item, a permission or an attempt", async () => {
    const placed = await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const allowed = await allowFixtureNotifications(phone);
    await sending(allowed, placed.inboxItemId);
    await refusedWith(asApp((tx) => tx.memberPushAttempt.deleteMany({})), "42501");
    await refusedWith(asApp((tx) => tx.memberPushSubscription.deleteMany({})), "42501");
    await refusedWith(asApp((tx) => tx.memberInboxItem.deleteMany({})), "42501");
    await refusedWith(asApp((tx) => tx.memberMessage.deleteMany({})), "42501");
  });
});

describe("a phone's permission to be woken", () => {
  it("allows one live permission per phone, and ends a permission only once", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const first = await permission(phone);

    // Raw SQL, for the name of the index the database reports.
    const address = fixturePushAddress();
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "MemberPushSubscription" ("id", "tenantId", "memberId", "deviceId", "allowedInSessionId",
             "endpoint", "p256dh", "auth", "serviceHost", "vapidKeyId", "consentText", "expiresAt")
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'fcm.googleapis.com', $8,
             'A test phone allowed notifications.', (now() AT TIME ZONE 'UTC') + interval '1 hour')`,
          [TENANT_A.id, MEMBER_A, phone.deviceId, phone.sessionId, address.endpoint, address.p256dh, address.auth, FIXTURE_KEY_ID],
        ),
      ),
      (error: { code?: string; constraint?: string }) => {
        assert.equal(error.code, "23505");
        assert.equal(error.constraint, "MemberPushSubscription_one_live_per_phone");
        return true;
      },
    );

    const second = await permission(await enrolFixturePhone(TENANT_A.id, MEMBER_A));
    await guardRefuses(
      asApp((tx) =>
        tx.memberPushSubscription.update({ where: { id: second.id }, data: { expiresAt: new Date(Date.now() + 60_000) } }),
      ),
      /never changed, only ended/,
    );

    await asApp((tx) => endPermissions(tx, { id: first.id }, "MEMBER_WITHDREW", { sessionId: phone.sessionId }));
    await guardRefuses(
      asApp((tx) =>
        tx.memberPushSubscription.update({ where: { id: first.id }, data: { endedAt: null, endedReason: null } }),
      ),
      /stays ended/,
    );
    const ended = await subscription(first.id);
    assert.equal(ended.endedReason, "MEMBER_WITHDREW");
  });

  it("wipes the address when a permission ends", async () => {
    const one = await permission(await enrolFixturePhone(TENANT_A.id, MEMBER_A));
    const ended = await asApp((tx) => endPermissions(tx, { id: one.id }, "EXPIRED"));
    assert.equal(ended, 1);
    const row = await subscription(one.id);
    assert.deepEqual([row.endpoint, row.p256dh, row.auth], [null, null, null]);
    assert.equal(row.endedReason, "EXPIRED");

    const two = await permission(await enrolFixturePhone(TENANT_A.id, MEMBER_A));
    await assert.rejects(
      asApp((tx) =>
        tx.memberPushSubscription.update({
          where: { id: two.id },
          data: { endedAt: new Date(), endedReason: "EXPIRED", p256dh: null, auth: null },
        }),
      ),
      /MemberPushSubscription_ended_has_no_address/,
    );
  });

  it("cuts a permission to twelve hours, and to the phone's own end", async () => {
    const month = new Date(Date.now() + 30 * 86_400_000);
    const long = await permission(await enrolFixturePhone(TENANT_A.id, MEMBER_A), { expiresAt: month });
    assert.ok(
      long.expiresAt.getTime() <= long.allowedAt.getTime() + 12 * 3_600_000,
      `a permission asked for a month was kept until ${long.expiresAt.toISOString()}`,
    );

    const hour = new Date(Date.now() + 3_600_000);
    const shortPhone = await enrolFixturePhone(TENANT_A.id, MEMBER_A, { deviceExpiresAt: hour });
    const short = await permission(shortPhone, { expiresAt: month });
    const device = await asApp((tx) => tx.memberDevice.findUniqueOrThrow({ where: { id: shortPhone.deviceId } }));
    assert.ok(short.expiresAt.getTime() <= device.expiresAt.getTime(), "a permission outlived its phone");
  });

  it("refuses a permission from a session or a phone that has ended", async () => {
    const signedOut = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "MemberSession" SET "revokedAt" = (now() AT TIME ZONE 'UTC') WHERE "id" = $1`, [signedOut.sessionId]),
    );
    await guardRefuses(permission(signedOut), /signed in now/);

    const ended = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "MemberDevice" SET "revokedAt" = (now() AT TIME ZONE 'UTC') WHERE "id" = $1`, [ended.deviceId]),
    );
    await guardRefuses(permission(ended), /signed in now/);
  });

  it("ends a phone's notifications when the phone is ended, by a new code or by wrong PINs", async () => {
    const enrol = async () => {
      const { code } = await withActor(ownerA, office, (dal) => dal.memberApp.issueCode(MEMBER_A));
      return withMemberCookiesForTests({}, () => enrolWithCode(code, PIN));
    };

    const first = await enrol();
    const firstAllowed = await allowFixtureNotifications(first.member);
    const second = await enrol();
    const replaced = await subscription(firstAllowed);
    assert.equal(replaced.endedReason, "PHONE_ENDED");
    assert.equal(replaced.endpoint, null);

    const secondAllowed = await allowFixtureNotifications(second.member);
    const now = new Date();
    // Each attempt a hold's length after the last, so the hold never decides.
    const at = (i: number) => new Date(now.getTime() + (i + 1) * 16 * 60_000);
    await withMemberCookiesForTests({ device: second.deviceCookie }, async () => {
      for (let i = 0; i < 15; i += 1) await assert.rejects(signInWithPin(OTHER_PIN, at(i)));
    });
    const guessed = await subscription(secondAllowed);
    assert.equal(guessed.endedReason, "PHONE_ENDED");
    assert.equal(guessed.endpoint, null);
  });

  it("names the office when the office ends access on the phone", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const allowed = await allowFixtureNotifications(phone);
    await withActor(ownerA, office, (dal) => dal.memberApp.endAccess(MEMBER_A));
    const row = await subscription(allowed);
    assert.equal(row.endedReason, "OFFICE_ENDED");
    assert.equal(row.endedByUserId, USER_A.id);
    assert.equal(row.endpoint, null);
  });
});

describe("waking a phone", () => {
  it("shows that an existing permission can no longer be sent to once the parlour is LIVE", async () => {
    const placed = await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    const allowed = await allowFixtureNotifications(await enrolFixturePhone(TENANT_A.id, MEMBER_A));
    await setTenantKind(TENANT_A.id, "LIVE");

    // The application asks first, and says why, without sending.
    const claim = await withActor(ownerA, purpose, (dal) =>
      dal.messages.claimPush({
        inboxItemId: placed.inboxItemId,
        subscriptionId: allowed,
        keyId: FIXTURE_KEY_ID,
        dailyLimit: 50,
        now: new Date(),
        hours: { from: 0, to: 24 },
      }),
    );
    assert.deepEqual(claim, { outcome: "SKIPPED", reason: "CLOSED" });
    await guardRefuses(sending(allowed, placed.inboxItemId), /member app is closed/);
  });

  it("refuses an attempt that pairs parlour B's permission with parlour A's receipt", async () => {
    await openMemberApp(TENANT_B.id);
    const fromB = await allowFixtureNotifications(await enrolFixturePhone(TENANT_B.id, MEMBER_B));
    const inA = await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    // Skipped, which the guard lets through without asking about the
    // phone: the key on the parlour and the member is what refuses it.
    await assert.rejects(
      asOperator(TENANT_A.id, (q) =>
        q(
          `INSERT INTO "MemberPushAttempt" ("id", "tenantId", "memberId", "subscriptionId", "inboxItemId", "status", "reason")
           VALUES (gen_random_uuid(), $1, $2, $3, $4, 'SKIPPED', 'QUIET_HOURS')`,
          [TENANT_A.id, MEMBER_A, fromB, inA.inboxItemId],
        ),
      ),
      (error: { code?: string }) => {
        assert.equal(error.code, "23503");
        return true;
      },
    );
    // Parlour B's own staff cannot name A's receipt either.
    await refusedWith(
      asApp(
        (tx) =>
          tx.memberPushAttempt.create({
            data: {
              tenantId: TENANT_B.id,
              memberId: MEMBER_B,
              subscriptionId: fromB,
              inboxItemId: inA.inboxItemId,
              status: "SKIPPED",
              reason: "QUIET_HOURS",
            },
          }),
        ownerB,
      ),
      "23503",
    );
  });

  it("refuses a sending attempt for a family held after the receipt was placed", async () => {
    const placed = await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    const allowed = await allowFixtureNotifications(await enrolFixturePhone(TENANT_A.id, MEMBER_A));
    await linkCase();
    await guardRefuses(sending(allowed, placed.inboxItemId), /No phone of theirs is woken/);
  });

  it("refuses a sending attempt for a member who became the linked informant on a funeral after the receipt was placed, until the link is taken off", async () => {
    const placed = await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    const allowed = await allowFixtureNotifications(await enrolFixturePhone(TENANT_A.id, MEMBER_A));
    const informantId = await linkInformant();
    await guardRefuses(sending(allowed, placed.inboxItemId), /No phone of theirs is woken/);
    // The link alone held them, so taking it off releases them.
    await unlinkInformant(informantId);
    await sending(allowed, placed.inboxItemId);
  });

  it("settles an attempt once", async () => {
    const placed = await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    const allowed = await allowFixtureNotifications(await enrolFixturePhone(TENANT_A.id, MEMBER_A));
    const attempt = await sending(allowed, placed.inboxItemId);
    const accepted = await asApp((tx) =>
      tx.memberPushAttempt.update({ where: { id: attempt.id }, data: { status: "ACCEPTED", httpStatus: 201 } }),
    );
    assert.ok(accepted.finishedAt, "a settled attempt says when it was settled");
    await guardRefuses(
      asApp((tx) =>
        tx.memberPushAttempt.update({
          where: { id: attempt.id },
          data: { status: "FAILED", reason: "Changed afterwards.", httpStatus: 410 },
        }),
      ),
      /settled once/,
    );
  });
});

describe("what the application listens for", () => {
  it("names every guard sentence the application listens for", () => {
    const migration = readFileSync("prisma/migrations/20261008090100_member_inbox_push/migration.sql", "utf8");
    for (const sentence of GUARD_SENTENCES) {
      assert.ok(migration.includes(sentence.replaceAll("'", "''")), `the migration never raises: ${sentence}`);
    }
  });
});
