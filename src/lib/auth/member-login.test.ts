/**
 * A member's phone, end to end: the office issues a code, the phone enrols
 * with it, the PIN opens a session, the member reads their cover, and the
 * office ends it.
 *
 *   npx tsx --test src/lib/auth/member-login.test.ts
 *
 * Through the same functions the pages and actions call, against a real
 * Postgres. Named as sentences. Serial, with the rest of the suite.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import {
  MemberAuthError,
  PHONE_ENDED,
  enrolWithCode,
  phoneState,
  signInWithPin,
  signOutMember,
} from "./member-login";
import { lookupMemberAccessCode, lookupMemberDevice, lookupMemberSession } from "./lookups";
import { hashToken, readMemberToken, readSessionToken, signMemberCookie } from "./token";
import { ENROL_REFUSED, PIN_REFUSED, formatAccessCode } from "@/lib/member-access";
import { INVALID_MEMBER_SESSION, NO_MEMBER_SESSION, requireMember, withMemberCookiesForTests } from "@/lib/db/member";
import { withMember } from "@/lib/db/member-dal";
import { withActor } from "@/lib/db/dal";
import { requireActor, withSessionCookieForTests } from "@/lib/db/actor";
import { disconnect } from "@/lib/db/client";
import type { Actor } from "@/lib/db/actor";
import {
  TENANT_A,
  TENANT_B,
  MEMBER_A,
  MEMBER_A2,
  MEMBER_B,
  USER_A,
  USER_B,
  DRIVER_A,
  addFixtureMember,
  appPool,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "@/lib/db/test-support";

const PIN = "482915";
const OTHER_PIN = "739104";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const office = { purpose: "test: give a member their cover on their phone", route: "/book" };
const reading = { purpose: "test: member reads their cover", route: "/my" };

let app: Pool;

async function issue(actor: Actor = ownerA, memberId: string = MEMBER_A) {
  return withActor(actor, office, (dal) => dal.memberApp.issueCode(memberId));
}

/** A phone enrolled for MEMBER_A, with both cookies. */
async function enrolledPhone(now = new Date()) {
  const { code } = await issue();
  return withMemberCookiesForTests({}, () => enrolWithCode(code, PIN, now));
}

async function trail(tenantId: string = TENANT_A.id) {
  return withActor(
    { ...ownerA, tenantId, email: "test-harness" },
    { purpose: "test harness inspecting the trail" },
    (dal) =>
      dal.unaudited.auditLog.findMany({
        where: { OR: [{ actorMemberId: { not: null } }, { entity: { startsWith: "Member" } }] },
        orderBy: { at: "asc" },
        select: { action: true, entity: true, entityId: true, actorId: true, actorMemberId: true, meta: true },
      }),
  );
}

before(async () => {
  app = appPool();
});

beforeEach(async () => {
  await seedTwoTenants();
  await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lindiwe Mokoena" });
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await app.end();
  await disconnect();
});

describe("the office giving a member a code", () => {
  it("returns the code once and stores only its hash", async () => {
    const { code, expiresAt } = await issue();
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{12}$/);
    assert.ok(expiresAt.getTime() > Date.now() + 6 * 24 * 60 * 60 * 1000);

    const row = await lookupMemberAccessCode(hashToken(code));
    assert.equal(row?.memberId, MEMBER_A);
    assert.equal(row?.tenantId, TENANT_A.id);
    const stored = await asOperator(TENANT_A.id, (q) => q(`SELECT "codeHash" FROM "MemberAccessCode"`));
    assert.deepEqual(stored.rows.map((r) => r.codeHash), [hashToken(code)]);
  });

  it("never writes the code into the audit trail", async () => {
    const { code } = await issue();
    const rows = await trail();
    const written = JSON.stringify(rows);
    assert.equal(written.includes(code), false);
    assert.equal(written.includes(formatAccessCode(code)), false);
    assert.equal(written.includes(hashToken(code)), false);
    assert.ok(rows.some((r) => r.action === "CREATE" && r.entity === "MemberAccessCode" && r.actorId === USER_A.id));
  });

  it("withdraws the code still waiting when it issues another", async () => {
    const first = await issue();
    const second = await issue();
    assert.notEqual(first.code, second.code);
    assert.ok((await lookupMemberAccessCode(hashToken(first.code)))?.revokedAt);
    await assert.rejects(withMemberCookiesForTests({}, () => enrolWithCode(first.code, PIN)), {
      message: ENROL_REFUSED,
    });
    await withMemberCookiesForTests({}, () => enrolWithCode(second.code, PIN));
  });

  it("is refused to a driver, who does not see the book", async () => {
    await assert.rejects(issue(driverA), { name: "AccessDeniedError" });
  });

  it("is refused for a member of another parlour", async () => {
    await assert.rejects(issue(ownerA, MEMBER_B), /not on this parlour's book/);
  });

  it("tells the office whether a code is waiting and whether a phone is set up, and nothing secret", async () => {
    const before = await withActor(ownerA, office, (dal) => dal.memberApp.status(MEMBER_A));
    assert.deepEqual(before, { waitingCode: null, phone: null, notifications: null });
    await issue();
    const waiting = await withActor(ownerA, office, (dal) => dal.memberApp.status(MEMBER_A));
    assert.equal(waiting.waitingCode?.issuedBy, USER_A.name);
    assert.equal(waiting.phone, null);
    await withMemberCookiesForTests({}, async () => {
      const { code } = await issue();
      await enrolWithCode(code, PIN);
    });
    const set = await withActor(ownerA, office, (dal) => dal.memberApp.status(MEMBER_A));
    assert.equal(set.waitingCode, null);
    assert.ok(set.phone?.lastSignedInAt);
    assert.equal(set.notifications, null, "set up, and nobody has allowed notifications on it");
    assert.doesNotMatch(JSON.stringify(set), /hash|token/i);
  });
});

describe("a phone enrolling with the code", () => {
  it("enrols the phone and opens a session for that member only", async () => {
    const enrolled = await enrolledPhone();
    assert.equal(enrolled.member.memberId, MEMBER_A);
    assert.equal(enrolled.member.tenantId, TENANT_A.id);
    const member = await withMemberCookiesForTests({ session: enrolled.sessionCookie }, () => requireMember());
    assert.deepEqual(member, enrolled.member);
  });

  it("accepts the code typed in lower case and with spaces, as it is read aloud", async () => {
    const { code } = await issue();
    const typed = formatAccessCode(code).toLowerCase().replace(/-/g, " ");
    await withMemberCookiesForTests({}, () => enrolWithCode(typed, PIN));
  });

  it("works once: the same code cannot enrol a second phone", async () => {
    const { code } = await issue();
    await withMemberCookiesForTests({}, () => enrolWithCode(code, PIN));
    await assert.rejects(withMemberCookiesForTests({}, () => enrolWithCode(code, OTHER_PIN)), {
      message: ENROL_REFUSED,
    });
  });

  it("lets only one of two phones racing with one code through", async () => {
    const { code } = await issue();
    const results = await Promise.allSettled([
      withMemberCookiesForTests({}, () => enrolWithCode(code, PIN)),
      withMemberCookiesForTests({}, () => enrolWithCode(code, OTHER_PIN)),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    // The loser is recorded whichever way it lost: at the claim, or at the
    // lookup if the winner had already committed.
    const refused = (await trail()).filter((r) => r.action === "LOGIN_FAILED" && r.entity === "MemberAccessCode");
    assert.equal(refused.length, 1);
    assert.ok(["claimed", "used"].includes((refused[0].meta as { reason: string }).reason));
  });

  it("is refused after seven days, and the refusal is recorded against that member", async () => {
    const { code } = await issue();
    const later = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    await assert.rejects(withMemberCookiesForTests({}, () => enrolWithCode(code, PIN, later)), {
      message: ENROL_REFUSED,
    });
    const failed = (await trail()).filter((r) => r.action === "LOGIN_FAILED");
    assert.deepEqual(
      failed.map((r) => [r.entity, r.actorMemberId, r.meta]),
      [["MemberAccessCode", MEMBER_A, { reason: "expired" }]],
    );
  });

  it("writes nothing anywhere for a code that exists nowhere", async () => {
    await assert.rejects(withMemberCookiesForTests({}, () => enrolWithCode("7KQ2-M9XD-4TFH", PIN)), {
      message: ENROL_REFUSED,
    });
    assert.deepEqual(await trail(), []);
    assert.deepEqual(await trail(TENANT_B.id), []);
  });

  it("refuses a PIN anybody would guess first, before the code is spent", async () => {
    const { code } = await issue();
    await assert.rejects(withMemberCookiesForTests({}, () => enrolWithCode(code, "123456")), MemberAuthError);
    await withMemberCookiesForTests({}, () => enrolWithCode(code, PIN));
  });

  it("ends the member's earlier phone and its session when a new code is used", async () => {
    const first = await enrolledPhone();
    const second = await enrolledPhone();
    await assert.rejects(
      withMemberCookiesForTests({ session: first.sessionCookie }, () => requireMember()),
      { message: INVALID_MEMBER_SESSION },
    );
    await assert.rejects(
      withMemberCookiesForTests({ device: first.deviceCookie }, () => signInWithPin(PIN)),
      { message: PHONE_ENDED },
    );
    await withMemberCookiesForTests({ session: second.sessionCookie }, () => requireMember());
  });
});

describe("the PIN on an enrolled phone", () => {
  it("opens a session with the right PIN", async () => {
    const phone = await enrolledPhone();
    const signedIn = await withMemberCookiesForTests({ device: phone.deviceCookie }, () => signInWithPin(PIN));
    assert.equal(signedIn.member.memberId, MEMBER_A);
    assert.equal(signedIn.member.deviceId, phone.member.deviceId);
  });

  it("is refused with a wrong PIN, in the same words as a phone that was never enrolled", async () => {
    const phone = await enrolledPhone();
    await assert.rejects(
      withMemberCookiesForTests({ device: phone.deviceCookie }, () => signInWithPin(OTHER_PIN)),
      { message: PIN_REFUSED },
    );
    await assert.rejects(withMemberCookiesForTests({}, () => signInWithPin(PIN)), { message: PIN_REFUSED });
  });

  it("holds the phone after five wrong PINs, even against the right one", async () => {
    const now = new Date();
    const phone = await enrolledPhone(now);
    await withMemberCookiesForTests({ device: phone.deviceCookie }, async () => {
      for (let i = 0; i < 5; i += 1) {
        await assert.rejects(signInWithPin(OTHER_PIN, new Date(now.getTime() + 1000 + i)), { message: PIN_REFUSED });
      }
      await assert.rejects(signInWithPin(PIN, new Date(now.getTime() + 2000)), { message: PIN_REFUSED });
    });
    const held = (await trail()).filter((r) => r.action === "LOGIN_FAILED");
    assert.equal(held.length, 6);
    assert.deepEqual(held.at(-1)?.meta, { held: true });
  });

  it("lets the phone go fifteen minutes after the last counted guess", async () => {
    const now = new Date();
    const phone = await enrolledPhone(now);
    await withMemberCookiesForTests({ device: phone.deviceCookie }, async () => {
      for (let i = 0; i < 5; i += 1) {
        await assert.rejects(signInWithPin(OTHER_PIN, new Date(now.getTime() + 1000 + i)));
      }
      await signInWithPin(PIN, new Date(now.getTime() + 16 * 60_000));
    });
  });

  it("counts four wrong PINs and still opens with the right one", async () => {
    const now = new Date();
    const phone = await enrolledPhone(now);
    await withMemberCookiesForTests({ device: phone.deviceCookie }, async () => {
      for (let i = 0; i < 4; i += 1) {
        await assert.rejects(signInWithPin(OTHER_PIN, new Date(now.getTime() + 1000 + i)));
      }
      await signInWithPin(PIN, new Date(now.getTime() + 2000));
    });
  });

  it("counts no more than five wrong PINs however many arrive at once", async () => {
    const phone = await enrolledPhone();
    const attempts = 30;
    await withMemberCookiesForTests({ device: phone.deviceCookie }, () =>
      Promise.allSettled(Array.from({ length: attempts }, () => signInWithPin(OTHER_PIN))),
    );
    const failed = (await trail()).filter((r) => r.action === "LOGIN_FAILED" && r.entity === "MemberDevice");
    const counted = failed.filter((r) => {
      const meta = (r.meta ?? {}) as { held?: boolean; busy?: boolean };
      return meta.held !== true && meta.busy !== true;
    });
    assert.equal(failed.length, attempts, "every attempt is recorded");
    assert.ok(counted.length <= 5, `${counted.length} wrong PINs were counted`);
  });

  it("ends the phone after fifteen wrong PINs since its last good sign-in", async () => {
    const now = new Date();
    const phone = await enrolledPhone(now);
    // Each attempt a hold's length after the last, so the hold never decides.
    const at = (i: number) => new Date(now.getTime() + (i + 1) * 16 * 60_000);
    await withMemberCookiesForTests({ device: phone.deviceCookie }, async () => {
      for (let i = 0; i < 14; i += 1) {
        await assert.rejects(signInWithPin(OTHER_PIN, at(i)), { message: PIN_REFUSED });
      }
      await assert.rejects(signInWithPin(OTHER_PIN, at(14)), { message: PHONE_ENDED });
      await assert.rejects(signInWithPin(PIN, at(15)), { message: PHONE_ENDED });
    });
    const ended = (await trail()).filter((r) => r.action === "UPDATE" && r.entity === "MemberDevice");
    assert.deepEqual(
      ended.map((r) => [r.actorMemberId, r.meta]),
      [[MEMBER_A, { access: "ended", reason: "wrong PINs", wrongPins: 15 }]],
    );
  });

  it("forgives wrong PINs before a good sign-in when counting towards the end", async () => {
    const now = new Date();
    const phone = await enrolledPhone(now);
    const at = (i: number) => new Date(now.getTime() + (i + 1) * 16 * 60_000);
    await withMemberCookiesForTests({ device: phone.deviceCookie }, async () => {
      for (let i = 0; i < 14; i += 1) {
        await assert.rejects(signInWithPin(OTHER_PIN, at(i)), { message: PIN_REFUSED });
      }
      await signInWithPin(PIN, at(14));
      await assert.rejects(signInWithPin(OTHER_PIN, at(15)), { message: PIN_REFUSED });
    });
  });

  it("does not hold another member's phone for one member's wrong PINs", async () => {
    const now = new Date();
    const phone = await enrolledPhone(now);
    const { code } = await issue(ownerA, MEMBER_A2);
    const other = await withMemberCookiesForTests({}, () => enrolWithCode(code, OTHER_PIN, now));
    await withMemberCookiesForTests({ device: phone.deviceCookie }, async () => {
      for (let i = 0; i < 5; i += 1) {
        await assert.rejects(signInWithPin(OTHER_PIN, new Date(now.getTime() + 1000 + i)));
      }
    });
    await withMemberCookiesForTests({ device: other.deviceCookie }, () =>
      signInWithPin(OTHER_PIN, new Date(now.getTime() + 2000)),
    );
  });

  it("refuses a device cookie presented as a session, and a staff cookie presented as either", async () => {
    const phone = await enrolledPhone();
    await assert.rejects(
      withMemberCookiesForTests({ session: phone.deviceCookie }, () => requireMember()),
      { message: INVALID_MEMBER_SESSION },
    );
    assert.equal(await readMemberToken(phone.sessionCookie, "fs:member-device"), null);
    // A member's cookie is never a staff session, whatever it hashes to.
    assert.equal(await readSessionToken(phone.sessionCookie), null);
    await assert.rejects(withSessionCookieForTests(phone.sessionCookie, () => requireActor()));
  });

  it("refuses a session that has run out", async () => {
    const phone = await enrolledPhone();
    await assert.rejects(
      withMemberCookiesForTests({ session: phone.sessionCookie }, () =>
        requireMember(new Date(Date.now() + 31 * 60_000)),
      ),
      { message: INVALID_MEMBER_SESSION },
    );
    // Running out of time is routine, and leaves nothing in the trail.
    assert.deepEqual((await trail()).filter((r) => r.action === "LOGIN_FAILED"), []);
  });

  it("asks for the PIN again when there is no session at all", async () => {
    await assert.rejects(withMemberCookiesForTests({}, () => requireMember()), { message: NO_MEMBER_SESSION });
  });

  it("refuses a forged cookie signed for a token nobody issued", async () => {
    const forged = await signMemberCookie("not-a-real-token", new Date(Date.now() + 60_000), "fs:member-session");
    await assert.rejects(withMemberCookiesForTests({ session: forged }, () => requireMember()), {
      message: INVALID_MEMBER_SESSION,
    });
  });
});

describe("signing out, and the office ending access", () => {
  it("ends the session on sign-out and keeps the phone enrolled", async () => {
    const phone = await enrolledPhone();
    await withMemberCookiesForTests({ session: phone.sessionCookie, device: phone.deviceCookie }, () => signOutMember());
    await assert.rejects(withMemberCookiesForTests({ session: phone.sessionCookie }, () => requireMember()));
    await withMemberCookiesForTests({ device: phone.deviceCookie }, () => signInWithPin(PIN));
  });

  it("ends the phone, its session and a waiting code when the office ends access", async () => {
    const phone = await enrolledPhone();
    const waiting = await issue();
    const ended = await withActor(ownerA, office, (dal) => dal.memberApp.endAccess(MEMBER_A));
    assert.deepEqual(ended, { phones: 1, codes: 1 });
    await assert.rejects(withMemberCookiesForTests({ session: phone.sessionCookie }, () => requireMember()));
    await assert.rejects(withMemberCookiesForTests({ device: phone.deviceCookie }, () => signInWithPin(PIN)), {
      message: PHONE_ENDED,
    });
    await assert.rejects(withMemberCookiesForTests({}, () => enrolWithCode(waiting.code, PIN)), {
      message: ENROL_REFUSED,
    });
    // The ended phone still being tried, on a page and with the PIN, is in
    // the trail: what the office looks for after ending a lost phone.
    const refused = (await trail()).filter((r) => r.action === "LOGIN_FAILED" && r.actorMemberId === MEMBER_A);
    assert.deepEqual(
      refused.map((r) => [r.entity, r.meta]),
      [
        ["MemberSession", { reason: "phone ended" }],
        ["MemberDevice", { held: true, reason: "ended" }],
        ["MemberAccessCode", { reason: "withdrawn" }],
      ],
    );
    assert.deepEqual(await withMemberCookiesForTests({ device: phone.deviceCookie }, () => phoneState()), {
      kind: "ended",
    });
  });
});

describe("the sign-in page's view of a phone", () => {
  it("shows the parlour's name and never the member's", async () => {
    const phone = await enrolledPhone();
    const state = await withMemberCookiesForTests({ device: phone.deviceCookie }, () => phoneState());
    assert.deepEqual(state, { kind: "enrolled", parlourName: TENANT_A.name });
    assert.equal(JSON.stringify(state).includes("Mokoena"), false);
  });

  it("says a phone with no cookie is not enrolled", async () => {
    assert.deepEqual(await withMemberCookiesForTests({}, () => phoneState()), { kind: "not-enrolled" });
  });
});

describe("a member reading their cover through withMember", () => {
  it("reads their own cover and records the read as the member", async () => {
    const phone = await enrolledPhone();
    const member = await withMemberCookiesForTests({ session: phone.sessionCookie }, () => requireMember());
    const cover = await withMember(member, reading, (dal) => dal.cover());
    assert.equal(cover?.member.fullName, "Thandi Mokoena");
    const read = (await trail()).filter((r) => r.action === "READ" && r.entity === "Member");
    assert.deepEqual(
      read.map((r) => [r.actorMemberId, r.actorId, r.entityId]),
      [[MEMBER_A, null, MEMBER_A]],
    );
  });

  it("finds nothing when asked by id for another member's certificate, and records the attempt", async () => {
    const certificate = await asOperator(TENANT_A.id, async (q) =>
      (
        await q(
          `INSERT INTO "Certificate" (id, "tenantId", "memberId", token, snapshot)
           VALUES (gen_random_uuid(), $1, $2, gen_random_uuid()::text, '{}'::jsonb) RETURNING id`,
          [TENANT_A.id, MEMBER_A2],
        )
      ).rows[0].id as string,
    );
    const phone = await enrolledPhone();
    const member = await withMemberCookiesForTests({ session: phone.sessionCookie }, () => requireMember());
    const found = await withMember(member, reading, (dal) => dal.certificate(certificate));
    assert.equal(found, null);
    const attempt = (await trail()).find((r) => r.entity === "Certificate");
    assert.deepEqual(
      [attempt?.actorMemberId, attempt?.entityId, attempt?.meta],
      [MEMBER_A, certificate, { found: false }],
    );
  });

  it("cannot be pointed at another member by changing the principal's tenant", async () => {
    const phone = await enrolledPhone();
    const member = await withMemberCookiesForTests({ session: phone.sessionCookie }, () => requireMember());
    const cover = await withMember({ ...member, tenantId: TENANT_B.id }, reading, (dal) => dal.cover());
    assert.equal(cover, null);
  });

  it("refuses to open without a stated purpose", async () => {
    const phone = await enrolledPhone();
    const member = await withMemberCookiesForTests({ session: phone.sessionCookie }, () => requireMember());
    await assert.rejects(withMember(member, { purpose: " " }, (dal) => dal.cover()), /stated purpose/);
  });
});

describe("the lookups a phone uses before any parlour is known", () => {
  it("each return the one row a hash names, in whichever parlour it is", async () => {
    const a = await enrolledPhone();
    const { code } = await issue(ownerB, MEMBER_B);
    const b = await withMemberCookiesForTests({}, () => enrolWithCode(code, PIN));
    const token = async (cookie: string, aud: "fs:member-session" | "fs:member-device") =>
      hashToken((await readMemberToken(cookie, aud)) ?? "");
    assert.equal((await lookupMemberSession(await token(a.sessionCookie, "fs:member-session")))?.memberId, MEMBER_A);
    assert.equal((await lookupMemberSession(await token(b.sessionCookie, "fs:member-session")))?.memberId, MEMBER_B);
    assert.equal((await lookupMemberDevice(await token(b.deviceCookie ?? "", "fs:member-device")))?.tenantId, TENANT_B.id);
    assert.equal(await lookupMemberDevice(hashToken("nothing")), null);
  });
});
