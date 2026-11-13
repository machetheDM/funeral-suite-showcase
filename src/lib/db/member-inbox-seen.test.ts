/**
 * Which messages are new on a member's phone: placed after the phone last
 * opened Messages (migration 20261022100000), against the real database.
 *
 *   npx tsx --test src/lib/db/member-inbox-seen.test.ts
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { inboxNews, markInboxSeen } from "@/lib/auth/member-inbox-seen";
import { inboxNewLine } from "@/lib/member-words";
import { disconnect } from "./client";
import {
  MEMBER_A,
  MEMBER_A2,
  TENANT_A,
  addFixtureMember,
  asOperator,
  clearFixtures,
  closeAdminPool,
  enrolFixturePhone,
  openMemberApp,
  placeFixtureReceipt,
  saveFixtureTemplate,
  seedTwoTenants,
} from "./test-support";

const context = { purpose: "test: which messages are new on this phone", route: "/my" };

let undo: (() => Promise<void>) | undefined;

before(async () => {
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
  await asOperator(TENANT_A.id, (q) =>
    q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000 WHERE "id" = $1`, [MEMBER_A]),
  );
  undo = await openMemberApp(TENANT_A.id);
  await saveFixtureTemplate(TENANT_A.id, "PREMIUM_RECEIVED", "{parlour}: {name}, we received {amount} for {month}.");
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

describe("new messages on a member's phone", () => {
  it("counts every message as new on a phone that has never opened Messages", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    await placeFixtureReceipt(TENANT_A.id, MEMBER_A);

    assert.deepEqual(await inboxNews(phone, context), { unread: 2, seenAt: null });
  });

  it("counts only what came after the phone last opened Messages", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    assert.equal(await markInboxSeen(phone, context), true);
    assert.equal((await inboxNews(phone, context)).unread, 0);

    await placeFixtureReceipt(TENANT_A.id, MEMBER_A);

    const news = await inboxNews(phone, context);
    assert.equal(news.unread, 1);
    assert.ok(news.seenAt);
  });

  it("keeps it to the phone: a second phone of the same member still has them new", async () => {
    const first = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await placeFixtureReceipt(TENANT_A.id, MEMBER_A);
    await markInboxSeen(first, context);
    // A new code ends the phone before it; the new one starts with everything new.
    await asOperator(TENANT_A.id, (q) => q(`UPDATE "MemberDevice" SET "revokedAt" = app_now_utc() WHERE "id" = $1`, [first.deviceId]));
    const second = await enrolFixturePhone(TENANT_A.id, MEMBER_A);

    assert.equal((await inboxNews(second, context)).unread, 1);
    assert.equal(await markInboxSeen(first, context), false);
  });

  it("marks nothing for a phone that is another member's", async () => {
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Sipho Dlamini" });
    const theirs = await enrolFixturePhone(TENANT_A.id, MEMBER_A2);
    const mine = await enrolFixturePhone(TENANT_A.id, MEMBER_A);

    assert.equal(await markInboxSeen({ ...mine, deviceId: theirs.deviceId }, context), false);
    const seen = await asOperator(TENANT_A.id, async (q) =>
      (await q(`SELECT "inboxSeenAt" FROM "MemberDevice" WHERE "id" = $1`, [theirs.deviceId])).rows[0].inboxSeenAt,
    );
    assert.equal(seen, null);
  });

  it("records the marking as the member", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await markInboxSeen(phone, context);

    const rows = await asOperator(TENANT_A.id, async (q) =>
      (await q(`SELECT "actorMemberId", "meta" FROM "AuditLog" WHERE "entity" = 'MemberDevice' AND "action" = 'UPDATE'`)).rows,
    );
    assert.deepEqual(rows, [{ actorMemberId: MEMBER_A, meta: { inboxSeen: true } }]);
  });

  it("says nothing on Home when nothing is new", () => {
    assert.equal(inboxNewLine(0), null);
    assert.equal(inboxNewLine(1), "1 new since you last opened Messages.");
    assert.equal(inboxNewLine(3), "3 new since you last opened Messages.");
  });
});
