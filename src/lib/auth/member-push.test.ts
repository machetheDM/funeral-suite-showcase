/**
 * A member allowing, reading and turning off notifications on their own
 * phone, through src/lib/auth/member-push.ts and the database's guards.
 *
 *   npx tsx --test src/lib/auth/member-push.test.ts
 *
 * Each test starts from a fresh pair of parlours with parlour A's member app
 * open, and a push key made for the test, read the way the server reads
 * VAPID_PRIVATE_KEY and VAPID_SUBJECT.
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createECDH, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { withActor } from "@/lib/db/dal";
import type { Actor } from "@/lib/db/actor";
import { disconnect } from "@/lib/db/client";
import type { MemberPrincipal } from "@/lib/db/member";
import {
  TENANT_A,
  MEMBER_A,
  MEMBER_A2,
  USER_A,
  addFixtureMember,
  asOperator,
  clearFixtures,
  closeAdminPool,
  enrolFixturePhone,
  openMemberApp,
  seedTwoTenants,
  setTenantKind,
} from "@/lib/db/test-support";
import { notifyConsent } from "@/lib/member-words";
import { testPhone } from "@/lib/push/push-test-support";
import { allowNotifications, memberNotifications, turnOffNotifications } from "./member-push";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const inspect = { purpose: "test harness inspecting notifications" };
const onPhone = { purpose: "test: member's notifications", route: "/my/inbox" };

let undo: (() => Promise<void>) | undefined;
let env: Record<string, string>;

/** A push key as the server reads one: VAPID_PRIVATE_KEY and the office's https address. */
function pushEnv(): Record<string, string> {
  const key = createECDH("prime256v1");
  key.generateKeys();
  const d = key.getPrivateKey();
  return {
    VAPID_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32 - d.length), d]).toString("base64url"),
    VAPID_SUBJECT: "https://parlour.example",
  };
}

/** What a browser hands the page after the member pressed Allow. */
function browserSubscription(endpoint = testPhone().endpoint) {
  const phone = testPhone();
  return { endpoint, expirationTime: null, keys: phone.keys };
}

async function permissions() {
  return withActor(ownerA, inspect, (dal) =>
    dal.unaudited.memberPushSubscription.findMany({ orderBy: { allowedAt: "asc" } }),
  );
}

async function trail(action: "CREATE" | "READ" | "UPDATE") {
  return withActor(ownerA, inspect, (dal) =>
    dal.unaudited.auditLog.findMany({ where: { action, entity: "MemberPushSubscription" } }),
  );
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

let phone: MemberPrincipal;

before(async () => {
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
  undo = await openMemberApp(TENANT_A.id);
  env = pushEnv();
  phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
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

describe("allowing notifications on a member's phone", () => {
  it("allows notifications from a phone signed in now, and keeps the words the member agreed to", async () => {
    const given = browserSubscription();

    const outcome = await allowNotifications(phone, given, onPhone, new Date(), env);

    assert.equal(outcome, "ok");
    const [row] = await permissions();
    const { offer } = await memberNotifications(phone, onPhone, new Date(), env);
    assert.equal(row.consentText, notifyConsent(offer.parlourName));
    assert.equal(row.allowedInSessionId, phone.sessionId);
    assert.equal(row.endpoint, given.endpoint);
    const [created] = await trail("CREATE");
    assert.equal(created.actorMemberId, MEMBER_A, "recorded as the member, on their own phone");
    assert.equal(created.actorId, null);
    assert.ok(!JSON.stringify(created.meta).includes("https://"), "the trail never holds the address");
  });

  it("replaces the phone's earlier permission rather than keeping two", async () => {
    await allowNotifications(phone, browserSubscription(), onPhone, new Date(), env);
    await allowNotifications(phone, browserSubscription(), onPhone, new Date(), env);

    const [first, second] = await permissions();
    assert.equal(first.endedReason, "REPLACED");
    assert.equal(first.endpoint, null);
    assert.equal(second.endedAt, null);
  });

  it("moves an address another member of the parlour held to this phone", async () => {
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lindiwe Mahlangu" });
    const sharedBrowser = testPhone().endpoint;
    const other = await enrolFixturePhone(TENANT_A.id, MEMBER_A2);
    assert.equal(await allowNotifications(other, browserSubscription(sharedBrowser), onPhone, new Date(), env), "ok");

    assert.equal(await allowNotifications(phone, browserSubscription(sharedBrowser), onPhone, new Date(), env), "ok");

    const rows = await permissions();
    const theirs = rows.find((row) => row.memberId === MEMBER_A2);
    assert.equal(theirs?.endedReason, "REPLACED");
    assert.equal(rows.filter((row) => row.endedAt === null).length, 1);
  });

  it("refuses an address that is not a push service this app sends to, and records nothing but the refusal", async () => {
    const outcome = await allowNotifications(
      phone,
      browserSubscription("https://evil.example/push/1"),
      onPhone,
      new Date(),
      env,
    );

    assert.equal(outcome, "REFUSED_ADDRESS");
    assert.equal((await permissions()).length, 0);
    const [refused] = await trail("CREATE");
    assert.equal((refused.meta as Record<string, unknown>).refused, "address");
    assert.equal(refused.actorMemberId, MEMBER_A);
  });

  it("offers nothing when the member app is closed or push is not set up", async () => {
    assert.equal(await allowNotifications(phone, browserSubscription(), onPhone, new Date(), {}), "NOT_OFFERED");
    await setTenantKind(TENANT_A.id, "LIVE");
    assert.equal(await allowNotifications(phone, browserSubscription(), onPhone, new Date(), env), "NOT_OFFERED");
    assert.equal((await permissions()).length, 0);
  });

  it("refuses a phone that switched notifications on ten times in a day", async () => {
    for (let i = 0; i < 10; i += 1) {
      assert.equal(await allowNotifications(phone, browserSubscription(), onPhone, new Date(), env), "ok");
    }

    assert.equal(await allowNotifications(phone, browserSubscription(), onPhone, new Date(), env), "TOO_MANY");
  });

  it("asks for the PIN again when the session has ended", async () => {
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "MemberSession" SET "revokedAt" = app_now_utc() WHERE "id" = $1`, [phone.sessionId]),
    );

    assert.equal(await allowNotifications(phone, browserSubscription(), onPhone, new Date(), env), "SIGN_IN_AGAIN");
  });
});

describe("turning notifications off, and reading them", () => {
  it("turns notifications off as the member, naming the session", async () => {
    await allowNotifications(phone, browserSubscription(), onPhone, new Date(), env);

    assert.equal(await turnOffNotifications(phone, onPhone), "ok");
    assert.equal(await turnOffNotifications(phone, onPhone), "NONE", "nothing left to turn off");

    const [row] = await permissions();
    assert.equal(row.endedReason, "MEMBER_WITHDREW");
    assert.equal(row.endedBySessionId, phone.sessionId);
    assert.equal(row.endpoint, null);
  });

  it("tells the page whether this phone is allowed, and never the address", async () => {
    const given = browserSubscription();
    await allowNotifications(phone, given, onPhone, new Date(), env);

    const { offer, permission } = await memberNotifications(phone, onPhone, new Date(), env);

    assert.equal(offer.open, true);
    assert.equal(offer.pushReady, true);
    assert.ok(permission);
    for (const key of ["endpoint", "p256dh", "auth"]) assert.ok(!(key in permission), key);
    assert.equal(permission.liveEndpointSha256, sha256(given.endpoint));
  });

  it("leaves no address behind on a permission past its time, without a premium being recorded", async () => {
    await allowNotifications(phone, browserSubscription(), onPhone, new Date(), env);
    const [row] = await permissions();

    await memberNotifications(phone, onPhone, new Date(row.expiresAt.getTime() + 1_000), env);

    const [after] = await permissions();
    assert.equal(after.endedReason, "EXPIRED");
    assert.equal(after.endpoint, null);
    const premiums = await withActor(ownerA, inspect, (dal) => dal.unaudited.premiumEvent.count());
    assert.equal(premiums, 0);
  });

  it("records reading the permission as the member", async () => {
    await memberNotifications(phone, onPhone, new Date(), env);

    const [read] = await trail("READ");
    assert.equal(read.actorMemberId, MEMBER_A);
    assert.equal(read.actorId, null);
  });

  it("runs as the application's role, never as the member's", () => {
    const source = readFileSync("src/lib/auth/member-push.ts", "utf8");
    assert.ok(!/import[^;]*\bwithMember\b/.test(source));
    assert.ok(!source.includes("member-dal"));
  });
});
