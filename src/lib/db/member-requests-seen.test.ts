/**
 * Telling a member in the app that the office has looked at what they
 * asked for: requests closed after this phone last opened Ask the office
 * (migration 20261023090000), against the real database.
 *
 *   npx tsx --test src/lib/db/member-requests-seen.test.ts
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { askOffice } from "@/lib/auth/member-requests";
import { markRequestsSeen, requestNews } from "@/lib/auth/member-requests-seen";
import { requestsNewsLine } from "@/lib/member-words";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import type { MemberPrincipal } from "./member";
import {
  MEMBER_A,
  MEMBER_A2,
  TENANT_A,
  USER_A,
  addFixtureMember,
  asOperator,
  clearFixtures,
  closeAdminPool,
  enrolFixturePhone,
  openMemberApp,
  seedTwoTenants,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const office = { purpose: "test: office closes a member's request", route: "/book" };
const context = { purpose: "test: what the office looked at", route: "/my" };

let undo: (() => Promise<void>) | undefined;

before(async () => {
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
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

/** Asks for a call back, and returns the request's id. */
async function askForCall(phone: MemberPrincipal): Promise<string> {
  assert.equal(await askOffice(phone, { kind: "CALL_ME" }, context), "ok");
  const { rows } = await asOperator(TENANT_A.id, (q) =>
    q(`SELECT "id" FROM "MemberRequest" WHERE "memberId" = $1 AND "status" = 'OPEN'`, [phone.memberId]),
  );
  return String(rows[0].id);
}

async function close(id: string, status: "DONE" | "CLOSED") {
  await withActor(ownerA, office, (dal) => dal.memberRequests.close(id, status));
}

describe("the office has looked at what a member asked", () => {
  it("has nothing to say while a request is still waiting", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await askForCall(phone);
    assert.deepEqual(await requestNews(phone, context), { answered: 0, seenAt: null });
  });

  it("counts a request done, and one closed without a change, alike", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await close(await askForCall(phone), "DONE");
    await close(await askForCall(phone), "CLOSED");
    assert.equal((await requestNews(phone, context)).answered, 2);
  });

  it("stops counting once this phone has opened Ask the office, and counts the next one", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await close(await askForCall(phone), "DONE");
    assert.equal(await markRequestsSeen(phone, context), true);
    assert.equal((await requestNews(phone, context)).answered, 0);

    await close(await askForCall(phone), "DONE");
    const news = await requestNews(phone, context);
    assert.equal(news.answered, 1);
    assert.ok(news.seenAt);
  });

  it("counts only this member's requests", async () => {
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Second Holder" });
    const mine = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const theirs = await enrolFixturePhone(TENANT_A.id, MEMBER_A2);
    await close(await askForCall(theirs), "DONE");
    assert.equal((await requestNews(mine, context)).answered, 0);
  });

  it("marks nothing for a phone whose access has ended", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "MemberDevice" SET "revokedAt" = now() WHERE "id" = $1`, [phone.deviceId]),
    );
    assert.equal(await markRequestsSeen(phone, context), false);
  });

  it("says there is something to read, and never whether it was done", () => {
    assert.equal(requestsNewsLine(0), null);
    assert.equal(requestsNewsLine(1), "The office has looked at something you asked for.");
    assert.equal(requestsNewsLine(3), "The office has looked at 3 things you asked for.");
    for (const n of [1, 2]) assert.doesNotMatch(String(requestsNewsLine(n)), /done|closed|refused|declined/i);
  });
});
