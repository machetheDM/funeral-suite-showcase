/**
 * A member asking the office for something from their own phone, and the
 * office closing it (the member app, milestone 4; migration 20261022090000),
 * through the code that writes it and the database's guards together.
 *
 *   npx tsx --test src/lib/db/member-requests.test.ts
 *
 * Each test starts from a fresh pair of parlours with parlour A's member
 * app open (a DEMO parlour, messages in demonstration mode), and puts the
 * parlour back as it found it afterwards.
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { askOffice } from "@/lib/auth/member-requests";
import { parseRequestInput, REQUESTS_PER_DAY } from "@/lib/member-requests";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import type { MemberPrincipal } from "./member";
import { withMember } from "./member-dal";
import {
  DRIVER_A,
  MEMBER_A,
  MEMBER_A2,
  MEMBER_B,
  MEMBER_T,
  TENANT_A,
  TENANT_B,
  TENANT_T,
  USER_A,
  USER_T,
  addFixtureMember,
  appPool,
  asMember,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  enrolFixturePhone,
  openMemberApp,
  seedTrialFixture,
  seedTwoTenants,
  setMessageMode,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const ownerT: Actor = { userId: USER_T.id, tenantId: TENANT_T.id, email: USER_T.email, role: "OWNER" };
const asked = { purpose: "test: member asks the office", route: "/my/requests" };
const office = { purpose: "test: office handles a member's request", route: "/book" };
const inspect = { purpose: "test harness inspecting requests" };

let undo: (() => Promise<void>) | undefined;

async function requestsIn(tenantId: string = TENANT_A.id) {
  return asOperator(tenantId, async (q) => (await q(`SELECT * FROM "MemberRequest" ORDER BY "askedAt", "id"`)).rows);
}

async function addDependant(memberId = MEMBER_A, name = "Lerato Mokoena"): Promise<string> {
  const row = await withActor(ownerA, office, (dal) => dal.members.addDependant(memberId, { fullName: name, relation: "CHILD" }));
  return row.id;
}

/** Inserts a request as the operator, straight past the application, so only the database's rules stand. */
async function insertDirect(phone: MemberPrincipal, kind: string, extra = "NULL, NULL, NULL, NULL"): Promise<void> {
  await asOperator(phone.tenantId, (q) =>
    q(
      `INSERT INTO "MemberRequest" ("id", "tenantId", "memberId", "kind", "phone", "fullName", "relation", "dependantId",
                                    "askedOnDeviceId", "askedInSessionId")
       VALUES (gen_random_uuid(), $1, $2, $3::"MemberRequestKind", ${extra}, $4, $5)`,
      [phone.tenantId, phone.memberId, kind, phone.deviceId, phone.sessionId],
    ),
  );
}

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

describe("what a member's form may send", () => {
  it("reads only the fields of the kind chosen", () => {
    const parsed = parseRequestInput({ kind: "CALL_ME", phone: "082 555 1234", fullName: "Somebody" });
    assert.deepEqual(parsed, { ok: true, value: { kind: "CALL_ME" } });
  });

  it("refuses a number that is not one, under the number", () => {
    assert.deepEqual(parseRequestInput({ kind: "NEW_NUMBER", phone: "call me later" }), {
      ok: false,
      error: "Type the number with digits only, as you would dial it.",
      field: "phone",
    });
    assert.equal(parseRequestInput({ kind: "NEW_NUMBER", phone: "0821" }).ok, false);
    assert.equal(parseRequestInput({ kind: "NEW_NUMBER", phone: "+27 82 555 1234" }).ok, true);
  });

  it("asks who a person is to the member before they are asked for", () => {
    assert.deepEqual(parseRequestInput({ kind: "ADD_PERSON", fullName: "  Neo   Mokoena ", relation: "NIECE" }), {
      ok: false,
      error: "Choose who they are to you.",
      field: "relation",
    });
    assert.deepEqual(parseRequestInput({ kind: "ADD_PERSON", fullName: "  Neo   Mokoena ", relation: "CHILD" }), {
      ok: true,
      value: { kind: "ADD_PERSON", fullName: "Neo Mokoena", relation: "CHILD" },
    });
  });

  it("refuses a kind it does not know", () => {
    assert.equal(parseRequestInput({ kind: "COMPLAINT" }).ok, false);
  });
});

describe("a member asking the office", () => {
  it("records the request as the member, with the kind and not what was typed in the trail", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);

    const outcome = await askOffice(phone, { kind: "NEW_NUMBER", phone: "082 555 1234" }, asked);

    assert.equal(outcome, "ok");
    const [row] = await requestsIn();
    assert.equal(row.kind, "NEW_NUMBER");
    assert.equal(row.phone, "082 555 1234");
    assert.equal(row.status, "OPEN");
    assert.equal(row.askedInSessionId, phone.sessionId);
    const trail = await asOperator(TENANT_A.id, async (q) =>
      (await q(`SELECT * FROM "AuditLog" WHERE "entity" = 'MemberRequest' AND "action" = 'CREATE'`)).rows,
    );
    assert.equal(trail.length, 1);
    assert.equal(trail[0].actorMemberId, MEMBER_A);
    assert.deepEqual(trail[0].meta, { kind: "NEW_NUMBER" });
  });

  it("changes nothing on the book when a person is asked for", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);

    assert.equal(await askOffice(phone, { kind: "ADD_PERSON", fullName: "Neo Mokoena", relation: "CHILD" }, asked), "ok");

    const people = await withActor(ownerA, inspect, (dal) => dal.unaudited.dependant.count({ where: { memberId: MEMBER_A } }));
    assert.equal(people, 0);
  });

  it("is refused where the member app is closed, by the application and by the database", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await setMessageMode(TENANT_A.id, "OFF");

    assert.equal(await askOffice(phone, { kind: "CALL_ME" }, asked), "CLOSED");
    await assert.rejects(insertDirect(phone, "CALL_ME"), /The member app is closed for this parlour/);
    assert.equal((await requestsIn()).length, 0);
  });

  it("is refused from a phone whose sign-in has ended", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "MemberSession" SET "revokedAt" = app_now_utc() WHERE "id" = $1`, [phone.sessionId]),
    );

    assert.equal(await askOffice(phone, { kind: "CALL_ME" }, asked), "SIGN_IN_AGAIN");
    await assert.rejects(insertDirect(phone, "CALL_ME"), /signed in now/);
  });

  it("takes one open request of a kind, and says the office already has it", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    assert.equal(await askOffice(phone, { kind: "CALL_ME" }, asked), "ok");

    assert.equal(await askOffice(phone, { kind: "CALL_ME" }, asked), "ALREADY_WAITING");
    await assert.rejects(insertDirect(phone, "CALL_ME"), /MemberRequest_one_open_per_kind/);
    assert.equal(await askOffice(phone, { kind: "NEW_NUMBER", phone: "0825551234" }, asked), "ok");
  });

  it(`takes at most ${REQUESTS_PER_DAY} a day from one member, however they are closed`, async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    for (let i = 0; i < REQUESTS_PER_DAY; i++) {
      assert.equal(await askOffice(phone, { kind: "CALL_ME" }, asked), "ok");
      const [open] = (await requestsIn()).filter((row) => row.status === "OPEN");
      await withActor(ownerA, office, (dal) => dal.memberRequests.close(open.id as string, "DONE"));
    }

    assert.equal(await askOffice(phone, { kind: "CALL_ME" }, asked), "TOO_MANY");
    await assert.rejects(insertDirect(phone, "CALL_ME"), /Five requests a day/);
  });

  it("can only ask for somebody on the member's own cover to come off it", async () => {
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Sipho Dlamini" });
    const theirs = await addDependant(MEMBER_A2, "Zanele Dlamini");
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);

    assert.equal(await askOffice(phone, { kind: "REMOVE_PERSON", dependantId: theirs }, asked), "NOT_ON_COVER");
    await assert.rejects(
      insertDirect(phone, "REMOVE_PERSON", `NULL, NULL, NULL, '${theirs}'::uuid`),
      // The guard asks first; the key would refuse it if the guard did not.
      /Only somebody on the cover now/,
    );
  });

  it("refuses somebody who has already come off the cover", async () => {
    const own = await addDependant();
    await withActor(ownerA, office, (dal) => dal.members.removeDependant(MEMBER_A, own));
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);

    assert.equal(await askOffice(phone, { kind: "REMOVE_PERSON", dependantId: own }, asked), "NOT_ON_COVER");
    await assert.rejects(
      insertDirect(phone, "REMOVE_PERSON", `NULL, NULL, NULL, '${own}'::uuid`),
      /Only somebody on the cover now/,
    );
  });

  it("refuses a request whose fields do not fit its kind", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await assert.rejects(insertDirect(phone, "CALL_ME", `'0825551234', NULL, NULL, NULL`), /MemberRequest_fields_fit_kind/);
    await assert.rejects(insertDirect(phone, "NEW_NUMBER", `'not a number', NULL, NULL, NULL`), /MemberRequest_phone_is_a_number/);
  });
});

describe("the office handling a member's request", () => {
  it("closes it once, in the person's name, and never rewrites what was asked", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await askOffice(phone, { kind: "NEW_NUMBER", phone: "082 555 1234" }, asked);
    const [row] = await requestsIn();

    const closed = await withActor(ownerA, office, (dal) => dal.memberRequests.close(row.id as string, "DONE"));

    assert.equal(closed.status, "DONE");
    assert.equal(closed.handledByUserId, USER_A.id);
    assert.ok(closed.handledAt);
    await assert.rejects(
      withActor(ownerA, office, (dal) => dal.memberRequests.close(row.id as string, "CLOSED")),
      /already handled/,
    );
    await assert.rejects(
      asTenant(appPool(), TENANT_A.id, (q) =>
        q(`UPDATE "MemberRequest" SET "status" = 'CLOSED', "handledAt" = now(), "handledByUserId" = $1 WHERE "id" = $2`, [
          USER_A.id,
          row.id,
        ]),
      ),
      /A handled request stays as it was handled/,
    );
  });

  it("refuses to change what the member asked while it is open", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await askOffice(phone, { kind: "NEW_NUMBER", phone: "082 555 1234" }, asked);
    const [row] = await requestsIn();

    await assert.rejects(
      asTenant(appPool(), TENANT_A.id, (q) =>
        q(
          `UPDATE "MemberRequest" SET "phone" = '0820000000', "status" = 'DONE', "handledAt" = now(), "handledByUserId" = $1
            WHERE "id" = $2`,
          [USER_A.id, row.id],
        ),
      ),
      /What a member asked is never changed/,
    );
  });

  it("cannot remove a request", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await askOffice(phone, { kind: "CALL_ME" }, asked);

    await assert.rejects(
      asTenant(appPool(), TENANT_A.id, (q) => q(`DELETE FROM "MemberRequest"`)),
      /permission denied/,
    );
  });

  it("lists what is waiting across the parlour, oldest first, and records counts only", async () => {
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Sipho Dlamini" });
    const first = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    const second = await enrolFixturePhone(TENANT_A.id, MEMBER_A2);
    await askOffice(first, { kind: "CALL_ME" }, asked);
    await askOffice(second, { kind: "NEW_NUMBER", phone: "0825550000" }, asked);

    const waiting = await withActor(ownerA, office, (dal) => dal.memberRequests.waiting());

    assert.deepEqual(
      waiting.map((line) => [line.member.fullName, line.kind]),
      [
        ["Thandi Mokoena", "CALL_ME"],
        ["Sipho Dlamini", "NEW_NUMBER"],
      ],
    );
    const trail = await asOperator(TENANT_A.id, async (q) =>
      (await q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'MemberRequest' AND "action" = 'READ'`)).rows,
    );
    assert.deepEqual(trail[0].meta, { count: 2, waiting: true });
  });

  it("refuses a driver, as the book does", async () => {
    await assert.rejects(
      withActor(driverA, office, (dal) => dal.memberRequests.waiting()),
      (error) => error instanceof AccessDeniedError,
    );
  });

  it("takes somebody off the cover by date, keeping them on the record", async () => {
    const own = await addDependant();

    await withActor(ownerA, office, (dal) => dal.members.removeDependant(MEMBER_A, own));

    const row = await withActor(ownerA, inspect, (dal) => dal.unaudited.dependant.findUniqueOrThrow({ where: { id: own } }));
    assert.ok(row.removedAt);
    await assert.rejects(
      withActor(ownerA, office, (dal) => dal.members.removeDependant(MEMBER_A, own)),
      /already come off/,
    );
  });

  it("will not take a person off another member's cover by naming the wrong member", async () => {
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Sipho Dlamini" });
    const theirs = await addDependant(MEMBER_A2, "Zanele Dlamini");

    await assert.rejects(
      withActor(ownerA, office, (dal) => dal.members.removeDependant(MEMBER_A, theirs)),
      /not on this member's cover/,
    );
  });
});

describe("whose requests a member reads", () => {
  it("reads their own and nobody else's, in their parlour or another", async () => {
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Sipho Dlamini" });
    await askOffice(await enrolFixturePhone(TENANT_A.id, MEMBER_A), { kind: "CALL_ME" }, asked);
    await askOffice(await enrolFixturePhone(TENANT_A.id, MEMBER_A2), { kind: "CALL_ME" }, asked);

    const own = await asMember(appPool(), TENANT_A.id, MEMBER_A, async (q) =>
      (await q(`SELECT "memberId" FROM "MemberRequest"`)).rows,
    );
    assert.deepEqual(own, [{ memberId: MEMBER_A }]);
    const elsewhere = await asMember(appPool(), TENANT_B.id, MEMBER_B, async (q) =>
      (await q(`SELECT count(*)::int AS n FROM "MemberRequest"`)).rows[0].n,
    );
    assert.equal(elsewhere, 0);
    const nobody = await asMember(appPool(), TENANT_A.id, null, async (q) =>
      (await q(`SELECT count(*)::int AS n FROM "MemberRequest"`)).rows[0].n,
    );
    assert.equal(nobody, 0);
  });

  it("cannot write one from a member's own role", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await assert.rejects(
      asMember(appPool(), TENANT_A.id, MEMBER_A, (q) =>
        q(
          `INSERT INTO "MemberRequest" ("id", "tenantId", "memberId", "kind", "askedOnDeviceId", "askedInSessionId")
           VALUES (gen_random_uuid(), $1, $2, 'CALL_ME', $3, $4)`,
          [TENANT_A.id, MEMBER_A, phone.deviceId, phone.sessionId],
        ),
      ),
      /permission denied/,
    );
  });

  it("shows the member when it was done, and never who did it", async () => {
    const phone = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
    await askOffice(phone, { kind: "CALL_ME" }, asked);
    const [row] = await requestsIn();
    await withActor(ownerA, office, (dal) => dal.memberRequests.close(row.id as string, "DONE"));

    const read = await withMember(phone, asked, (dal) => dal.requests());

    assert.equal(read.requests.length, 1);
    assert.equal(read.requests[0].status, "DONE");
    assert.ok(read.requests[0].handledAt);
    assert.equal("handledByUserId" in read.requests[0], false);
  });
});

describe("a request in a trial parlour", () => {
  beforeEach(async () => {
    await seedTrialFixture();
  });

  it("marks a person asked for as made up, and refuses a real-looking number", async () => {
    const phone = await enrolFixturePhone(TENANT_T.id, MEMBER_T);

    assert.equal(await askOffice(phone, { kind: "ADD_PERSON", fullName: "Neo Test", relation: "CHILD" }, asked), "ok");
    assert.equal(await askOffice(phone, { kind: "NEW_NUMBER", phone: "082 555 1234" }, asked), "TRIAL_NUMBER");
    assert.equal(await askOffice(phone, { kind: "NEW_NUMBER", phone: "082 000 1234" }, asked), "ok");

    const rows = await requestsIn(TENANT_T.id);
    assert.deepEqual(
      rows.map((row) => [row.kind, row.fullName ?? row.phone]),
      [
        ["ADD_PERSON", "DEMO Neo Test"],
        ["NEW_NUMBER", "082 000 1234"],
      ],
    );
    await assert.rejects(
      insertDirect(phone, "ADD_PERSON", `NULL, 'Neo Real', 'CHILD', NULL`),
      /the name starts with DEMO/,
    );
    const waiting = await withActor(ownerT, office, (dal) => dal.memberRequests.waiting());
    assert.equal(waiting.length, 2);
  });
});
