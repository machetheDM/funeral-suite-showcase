/**
 * The follow-up list and the office's calls, through the data access layer:
 * who may read the list and log a call, what the audit trail keeps of each
 * (counts and an outcome, never a name, a number or a note), and that a
 * family held for a person is counted and never named. The database's own
 * refusals are in plans-and-calls.test.ts; this is what the office is told
 * first, and what it is given to show.
 *
 *   npx tsx --test src/lib/db/follow-up.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { previousPremiumPeriod } from "@/lib/book-position";
import { MEMBER_CALLS_SHOWN, callNumber } from "@/lib/follow-up";
import { parlourDayOf } from "@/lib/parlour-time";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  DRIVER_A,
  CASE_A,
  addFixtureInformant,
  asOperator,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const staffA: Actor = { ...ownerA, role: "STAFF" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };

const purpose = { purpose: "test the follow-up list", route: "/follow-up" };

const PREMIUM = 15_000;
const CURRENT = parlourDayOf(new Date()).slice(0, 7);
const PREVIOUS = previousPremiumPeriod(CURRENT) as string;
const TWO_BACK = previousPremiumPeriod(PREVIOUS) as string;

/**
 * A member of parlour A who joined three months ago and has paid only the
 * months named: with none, they are Lapsed. A number and permission to be
 * phoned unless the options say otherwise.
 */
async function enrol(
  name: string,
  no: string,
  opts: { phone?: string | null; callConsent?: boolean; paid?: string[] } = {},
) {
  const phone = opts.phone === undefined ? "082 123 4567" : opts.phone;
  const member = await withActor(ownerA, purpose, async (dal) => {
    const created = await dal.members.create({ membershipNo: no, fullName: name, monthlyPremiumCents: PREMIUM });
    if (phone) {
      await dal.members.setMessageContact(created.id, {
        phone,
        smsConsent: false,
        whatsappConsent: false,
        callConsent: opts.callConsent ?? true,
      });
    }
    for (const period of opts.paid ?? []) {
      await dal.members.recordPremium(created.id, { kind: "RECEIVED", method: "CASH", period, amountCents: PREMIUM });
    }
    return created;
  });
  // Three months back, so the two months before this one are owed.
  await asOperator(TENANT_A.id, (q) =>
    q(`UPDATE "Member" SET "createdAt" = $1 WHERE "id" = $2`, [`${TWO_BACK}-02T08:00:00Z`, member.id]),
  );
  return member;
}

function list(actor: Actor = staffA, only: "LAPSED" | "BEHIND" | null = null) {
  return withActor(actor, purpose, (dal) => dal.followUp.list(only));
}

function logCall(
  memberId: string,
  outcome: "REACHED" | "NO_ANSWER" | "WRONG_NUMBER" | "ASKED_NOT_TO_BE_CALLED",
  note: string | null = null,
) {
  return withActor(staffA, purpose, (dal) => dal.followUp.logCall(memberId, { outcome, note }));
}

async function auditRows(entity: string) {
  return withActor(ownerA, purpose, (dal) =>
    dal.unaudited.auditLog.findMany({ where: { entity }, orderBy: { at: "asc" } }),
  );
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

describe("the follow-up list, through the data access layer", () => {
  it("lists a lapsed member who agreed to be phoned with their number, and one who did not apart and without it", async () => {
    const callable = await enrol("Kgaugelo Mahlangu", "A-FU-1");
    const notAgreed = await enrol("Lesedi Mampuru", "A-FU-2", { callConsent: false });
    const result = await list();
    assert.deepEqual(
      result.toPhone.map((row) => [row.memberId, row.flag, row.phone]),
      [[callable.id, "LAPSED", "+27821234567"]],
    );
    assert.deepEqual(
      result.noPermission.map((row) => [row.memberId, row.missing, row.phone]),
      [[notAgreed.id, "NO_CALL_CONSENT", null]],
    );
    assert.deepEqual(result.toPhone[0].unpaidMonths, [PREVIOUS, TWO_BACK]);
    assert.equal(result.toPhone[0].amountUnpaidCents, 2 * PREMIUM);
  });

  it("lists a member who paid this month and last but not the month before as Behind, and filters by it", async () => {
    const behind = await enrol("Katlego Morena", "A-FU-3", { paid: [CURRENT, PREVIOUS] });
    await enrol("Kgaugelo Mahlangu", "A-FU-1");
    const result = await list(staffA, "BEHIND");
    assert.deepEqual(
      result.toPhone.map((row) => [row.memberId, row.flag]),
      [[behind.id, "BEHIND"]],
    );
    assert.deepEqual(result.counts, { all: 2, LAPSED: 1, BEHIND: 1 });
  });

  it("counts a family with a claim open and never names it, in what the page is given or in the trail", async () => {
    const held = await enrol("Nomvula Sithole", "A-FU-4");
    await withActor(ownerA, purpose, (dal) =>
      dal.members.openClaim(held.id, { slaDueAt: new Date(Date.now() + 86_400_000) }),
    );
    const result = await list();
    assert.deepEqual(result.toPhone, []);
    assert.deepEqual(result.noPermission, []);
    assert.deepEqual(result.held, [{ reason: "CLAIM_OPEN", count: 1 }]);
    assert.doesNotMatch(JSON.stringify(result), /Nomvula|A-FU-4|821234567/);
    assert.doesNotMatch(JSON.stringify(await auditRows("Member")), /Nomvula|A-FU-4|821234567/);
  });

  it("counts a member arranging a funeral as its linked informant under Held, never names them, and lists them again once unlinked", async () => {
    const arranging = await enrol("Nomvula Sithole", "A-FU-5");
    await addFixtureInformant(TENANT_A.id, CASE_A, { name: "Nomvula Sithole", phone: "082 123 4567" });
    // Before anybody links them, the informant's name and number match the
    // member's, and nothing holds them for it.
    assert.deepEqual((await list()).toPhone.map((row) => row.memberId), [arranging.id]);

    await withActor(staffA, purpose, (dal) => dal.cases.linkInformant(CASE_A, "A-FU-5"));
    const held = await list();
    assert.deepEqual(held.toPhone, []);
    assert.deepEqual(held.noPermission, []);
    assert.deepEqual(held.held, [{ reason: "CASE_OPEN", count: 1 }]);
    assert.doesNotMatch(JSON.stringify(held), /Nomvula|A-FU-5|821234567/);
    assert.doesNotMatch(JSON.stringify(await auditRows("Member")), /Nomvula|A-FU-5|821234567/);
    await assert.rejects(
      () => logCall(arranging.id, "NO_ANSWER"),
      /This family is held for a person\. Nobody phones them about premiums now\./,
    );

    await withActor(staffA, purpose, (dal) => dal.cases.unlinkInformant(CASE_A));
    assert.deepEqual((await list()).toPhone.map((row) => row.memberId), [arranging.id]);
  });

  it("records one read for the whole list, with counts and no name or number", async () => {
    await enrol("Kgaugelo Mahlangu", "A-FU-1");
    await enrol("Lesedi Mampuru", "A-FU-2", { callConsent: false });
    await list();
    const reads = (await auditRows("Member")).filter(
      (row) => row.action === "READ" && (row.meta as { followUp?: boolean } | null)?.followUp === true,
    );
    assert.equal(reads.length, 1);
    assert.equal(reads[0].entityId, null);
    assert.equal(reads[0].route, "/follow-up");
    // Three members: the two above and the one seedTwoTenants enrols.
    assert.deepEqual(reads[0].meta, {
      count: 3,
      followUp: true,
      only: null,
      toPhone: 1,
      noPermission: 1,
      held: 0,
    });
  });

  it("refuses a driver the list and the calls, as it refuses them the book, and records each refusal", async () => {
    const member = await enrol("Kgaugelo Mahlangu", "A-FU-1");
    await assert.rejects(() => list(driverA), AccessDeniedError);
    await assert.rejects(
      () => withActor(driverA, purpose, (dal) => dal.followUp.logCall(member.id, { outcome: "REACHED", note: null })),
      AccessDeniedError,
    );
    await assert.rejects(
      () => withActor(driverA, purpose, (dal) => dal.followUp.callsFor(member.id)),
      AccessDeniedError,
    );
    const denied = [...(await auditRows("Member")), ...(await auditRows("MemberCall"))].filter(
      (row) => row.action === "ACCESS_DENIED",
    );
    assert.equal(denied.length, 3);
  });

  it("keeps one parlour's members off another parlour's list", async () => {
    await enrol("Kgaugelo Mahlangu", "A-FU-1");
    const seenByB = await list(ownerB);
    assert.deepEqual(seenByB.toPhone, []);
    assert.deepEqual(seenByB.counts, { all: 0, LAPSED: 0, BEHIND: 0 });
  });

  it("says a demonstration parlour's numbers are not dialled, so its rows carry no link to dial", async () => {
    await enrol("Kgaugelo Mahlangu", "A-FU-1");
    assert.equal((await list()).demoParlour, false);
    await setTenantKind(TENANT_A.id, "DEMO");
    try {
      const result = await list();
      assert.equal(result.demoParlour, true);
      const shown = callNumber(result.toPhone[0].phone as string, result.demoParlour);
      assert.equal(shown.href, null);
      assert.match(shown.text, /\(demo number\)$/);
    } finally {
      await setTenantKind(TENANT_A.id, "LIVE");
    }
  });
});

describe("logging a call", () => {
  it("logs a call stamped by the database with who made it, and the trail keeps the outcome and nothing else", async () => {
    const member = await enrol("Kgaugelo Mahlangu", "A-FU-1");
    const started = Date.now();
    const call = await logCall(member.id, "REACHED", "Will pay on Friday at the office");
    assert.equal(call.calledByUserId, USER_A.id);
    assert.equal(call.note, "Will pay on Friday at the office");
    assert.ok(call.calledAt.getTime() >= started - 60_000);

    const created = (await auditRows("MemberCall")).filter((row) => row.action === "CREATE");
    assert.equal(created.length, 1);
    assert.equal(created[0].entityId, call.id);
    assert.deepEqual(created[0].meta, { outcome: "REACHED" });

    const row = (await list()).toPhone[0];
    assert.deepEqual(row.lastCall, { calledAt: call.calledAt, calledBy: USER_A.name, outcome: "REACHED" });
  });

  it("refuses a call to a member who has not agreed to be phoned, in the guard's own words", async () => {
    const member = await enrol("Lesedi Mampuru", "A-FU-2", { callConsent: false });
    await assert.rejects(
      () => logCall(member.id, "NO_ANSWER"),
      /A call is logged only to a number the member agreed to be phoned on\./,
    );
  });

  it("refuses a call to a family held for a person, in the guard's own words", async () => {
    const member = await enrol("Nomvula Sithole", "A-FU-4");
    await withActor(ownerA, purpose, (dal) =>
      dal.members.openClaim(member.id, { slaDueAt: new Date(Date.now() + 86_400_000) }),
    );
    await assert.rejects(
      () => logCall(member.id, "NO_ANSWER"),
      /This family is held for a person\. Nobody phones them about premiums now\./,
    );
    const calls = await withActor(staffA, purpose, (dal) => dal.followUp.callsFor(member.id));
    assert.equal(calls.hold, "CLAIM_OPEN");
    assert.equal(calls.callable, false);
  });

  it("refuses a member of another parlour as not on this parlour's book", async () => {
    const member = await enrol("Kgaugelo Mahlangu", "A-FU-1");
    await assert.rejects(
      () => withActor(ownerB, purpose, (dal) => dal.followUp.logCall(member.id, { outcome: "REACHED", note: null })),
      /That member is not on this parlour's book\./,
    );
  });

  it("refuses a note longer than 200 characters before the database is asked", async () => {
    const member = await enrol("Kgaugelo Mahlangu", "A-FU-1");
    await assert.rejects(() => logCall(member.id, "REACHED", "a".repeat(201)), /Keep the note to 200 characters/);
  });

  it("ends the permission to phone when the member asked not to be called, and moves them to No permission", async () => {
    const member = await enrol("Katlego Morena", "A-FU-3");
    await logCall(member.id, "ASKED_NOT_TO_BE_CALLED");
    const afterwards = await withActor(staffA, purpose, (dal) => dal.members.byId(member.id));
    assert.equal(afterwards?.callConsent, false);
    // Messages are another permission, and stay as they were.
    assert.equal(afterwards?.messagePhone, "+27821234567");
    const result = await list();
    assert.deepEqual(result.toPhone, []);
    assert.deepEqual(
      result.noPermission.map((row) => [row.memberId, row.missing]),
      [[member.id, "ASKED_NOT_TO_BE_CALLED"]],
    );
    await assert.rejects(() => logCall(member.id, "REACHED"), /agreed to be phoned on/);
  });

  it("ends the permission to phone when the number reached somebody else, and says that under No permission", async () => {
    const member = await enrol("Katlego Morena", "A-FU-3");
    await logCall(member.id, "WRONG_NUMBER");
    const result = await list();
    assert.deepEqual(result.toPhone, []);
    assert.deepEqual(
      result.noPermission.map((row) => [row.memberId, row.missing, row.phone]),
      [[member.id, "WRONG_NUMBER", null]],
    );
    const calls = await withActor(staffA, purpose, (dal) => dal.followUp.callsFor(member.id));
    assert.equal(calls.callable, false);
    await assert.rejects(() => logCall(member.id, "REACHED"), /agreed to be phoned on/);
  });

  it("lists a member's calls newest first with who made them, records that read against the member, and says another may be logged", async () => {
    const member = await enrol("Kgaugelo Mahlangu", "A-FU-1");
    await logCall(member.id, "NO_ANSWER");
    await logCall(member.id, "REACHED", "Spoke to her at lunch");
    const result = await withActor(staffA, purpose, (dal) => dal.followUp.callsFor(member.id));
    assert.deepEqual(
      result.calls.map((call) => [call.outcome, call.calledBy.name]),
      [
        ["REACHED", USER_A.name],
        ["NO_ANSWER", USER_A.name],
      ],
    );
    assert.equal(result.total, 2);
    assert.equal(result.hold, null);
    assert.equal(result.callable, true);
    const reads = (await auditRows("Member")).filter(
      (row) => row.action === "READ" && row.entityId === member.id && (row.meta as { calls?: number }).calls === 2,
    );
    assert.equal(reads.length, 1);
  });

  it("shows a member's newest fifty calls and counts every one, so the page can say the list is cut", async () => {
    const member = await enrol("Kgaugelo Mahlangu", "A-FU-1");
    await asOperator(TENANT_A.id, (q) =>
      q(
        `INSERT INTO "MemberCall" ("id", "tenantId", "memberId", "calledByUserId", "outcome")
         SELECT gen_random_uuid(), $1, $2, $3, 'NO_ANSWER' FROM generate_series(1, $4::int)`,
        [TENANT_A.id, member.id, USER_A.id, MEMBER_CALLS_SHOWN + 1],
      ),
    );
    const result = await withActor(staffA, purpose, (dal) => dal.followUp.callsFor(member.id));
    assert.equal(result.calls.length, MEMBER_CALLS_SHOWN);
    assert.equal(result.total, MEMBER_CALLS_SHOWN + 1);
  });

  it("logs a call in a demonstration parlour, which shows the record without dialling anybody", async () => {
    const member = await enrol("Kgaugelo Mahlangu", "A-FU-1");
    await setTenantKind(TENANT_A.id, "DEMO");
    try {
      const call = await logCall(member.id, "NO_ANSWER");
      assert.equal(call.outcome, "NO_ANSWER");
    } finally {
      await setTenantKind(TENANT_A.id, "LIVE");
    }
  });
});
