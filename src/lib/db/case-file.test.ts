/**
 * Phase 1 night-call slice: open a case file from a first call, and keep a
 * driver out of the book and the case file. Also the member whose cover a
 * funeral is under, which holds that family's messages for a person, and
 * the member a person says the informant is, which holds them the same way.
 *
 *   npx tsx --test src/lib/db/case-file.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { holdReason } from "./push-permissions";
import { addParlourDays, parlourDayOf } from "@/lib/parlour-time";
import { DATE_OF_DEATH_PROBLEMS, dateColumn } from "@/lib/date-of-death";
import { ID_NUMBER_PROBLEMS } from "@/lib/sa-id";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  DRIVER_A,
  CASE_A,
  CASE_B,
  MEMBER_A,
  MEMBER_A2,
  MEMBER_B,
  addFixtureInformant,
  addFixtureMember,
  asOperator,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
} from "./test-support";

const ownerA: Actor = {
  userId: USER_A.id,
  tenantId: TENANT_A.id,
  email: USER_A.email,
  role: "OWNER",
};

const ownerB: Actor = {
  userId: USER_B.id,
  tenantId: TENANT_B.id,
  email: USER_B.email,
  role: "OWNER",
};

const driverA: Actor = {
  userId: DRIVER_A.id,
  tenantId: TENANT_A.id,
  email: DRIVER_A.email,
  role: "DRIVER",
};

const firstCall = {
  purpose: "night call intake",
  route: "/cases/new",
};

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

describe("opening a case from a first call", () => {
  it("creates the deceased, the informant, and a collection job together", async () => {
    const opened = await withActor(ownerA, firstCall, (dal) =>
      dal.cases.openFromFirstCall({
        reference: "A-C-NIGHT",
        firstCallNotes: "Called from Tembisa at 23:10",
        deceased: {
          fullName: "Mpho Dlamini",
          placeOfDeath: "Tembisa Hospital",
        },
        informant: {
          fullName: "Lindiwe Dlamini",
          phone: "+27821234567",
          relationship: "spouse",
          contactConsent: true,
          marketingConsent: false,
        },
        collection: {
          collectFrom: "Tembisa Hospital mortuary",
          deliverTo: "Test Parlour A cold room",
          distanceKm: 42.5,
        },
      }),
    );

    assert.equal(opened.reference, "A-C-NIGHT");
    assert.equal(opened.status, "OPEN");
    assert.equal(opened.deceased?.fullName, "Mpho Dlamini");
    assert.equal(opened.informant?.fullName, "Lindiwe Dlamini");
    assert.equal(opened.informant?.contactConsent, true);
    assert.equal(opened.informant?.marketingConsent, false);
    assert.equal(opened.collectionJobs.length, 1);
    assert.equal(opened.collectionJobs[0].collectFrom, "Tembisa Hospital mortuary");
    assert.equal(opened.collectionJobs[0].status, "PENDING");
  });

  it("records the create against the case it opened", async () => {
    const opened = await withActor(ownerA, firstCall, (dal) =>
      dal.cases.openFromFirstCall({
        deceased: { fullName: "Sello Moeketsi" },
        informant: {
          fullName: "Thandi Moeketsi",
          phone: "+27829876543",
          contactConsent: true,
          marketingConsent: false,
        },
        collection: {
          collectFrom: "Home, Marble Hall",
          deliverTo: "Test Parlour A",
        },
      }),
    );

    const entries = await withActor(
      ownerA,
      { purpose: "test harness inspecting the trail" },
      (dal) =>
        dal.unaudited.auditLog.findMany({
          where: { action: "CREATE", entity: "Case", entityId: opened.id },
        }),
    );

    assert.equal(entries.length, 1);
    assert.equal(entries[0].purpose, "night call intake");
  });

  it("keeps contact consent and marketing consent as separate facts", async () => {
    // Holding a number is not permission to market. A single checkbox that
    // sets both would erase the distinction AGENTS.md requires.
    const opened = await withActor(ownerA, firstCall, (dal) =>
      dal.cases.openFromFirstCall({
        deceased: { fullName: "Quiet Test" },
        informant: {
          fullName: "Caller Test",
          phone: "+27820000000",
          contactConsent: true,
          marketingConsent: false,
        },
        collection: { collectFrom: "A", deliverTo: "B" },
      }),
    );

    assert.equal(opened.informant?.contactConsent, true);
    assert.equal(opened.informant?.marketingConsent, false);
  });

  it("refuses a South African ID number that does not check out, and keeps one that does without its spaces", async () => {
    const open = (idNumber: string, idNumberNotSouthAfrican?: boolean) =>
      withActor(ownerA, firstCall, (dal) =>
        dal.cases.openFromFirstCall({
          deceased: { fullName: "Lerato Mokoena", idNumber, idNumberNotSouthAfrican },
          informant: { fullName: "Thabo Mokoena", phone: "+27820000042", contactConsent: true, marketingConsent: false },
          collection: { collectFrom: "Home, Ga-Masemola", deliverTo: "Test Parlour A" },
        }),
      );
    await assert.rejects(open("8001015009086"), { message: ID_NUMBER_PROBLEMS.checkDigit });
    await assert.rejects(open("800101500908"), { message: ID_NUMBER_PROBLEMS.length(12) });
    assert.equal((await open("800101 5009 087")).deceased?.idNumber, "8001015009087");
    assert.equal(
      (await open("8001015009086", true)).deceased?.idNumber,
      "8001015009086",
      "a number a person said is not South African is kept as typed",
    );
    assert.equal((await open("FN 123456")).deceased?.idNumber, "FN 123456");
  });

  it("keeps the date of death as the day it was, and refuses one after today", async () => {
    const open = (dateOfDeath: Date) =>
      withActor(ownerA, firstCall, (dal) =>
        dal.cases.openFromFirstCall({
          deceased: { fullName: "Lerato Mokoena", dateOfDeath },
          informant: { fullName: "Thabo Mokoena", phone: "+27820000042", contactConsent: true, marketingConsent: false },
          collection: { collectFrom: "Home, Ga-Masemola", deliverTo: "Test Parlour A" },
        }),
      );
    const opened = await open(dateColumn("2026-10-26"));
    assert.equal(opened.deceased?.dateOfDeath?.toISOString().slice(0, 10), "2026-10-26");
    const tomorrow = addParlourDays(parlourDayOf(new Date()), 1);
    await assert.rejects(open(dateColumn(tomorrow)), { message: DATE_OF_DEATH_PROBLEMS.future });
  });
});

describe("role checks inside the parlour", () => {
  it("refuses a driver who tries to open the book", async () => {
    await assert.rejects(
      withActor(driverA, { purpose: "curiosity", route: "/members" }, (dal) =>
        dal.members.byId(MEMBER_A),
      ),
      (e: unknown) => e instanceof AccessDeniedError,
    );
  });

  it("records a denied book access so the attempt survives the throw", async () => {
    await assert.rejects(
      withActor(driverA, { purpose: "curiosity", route: "/members" }, (dal) =>
        dal.members.list(),
      ),
      AccessDeniedError,
    );

    // Denial is on a second connection. If it shared the request transaction,
    // the throw would roll the evidence away and this would be empty.
    const denied = await withActor(
      ownerA,
      { purpose: "test harness inspecting denials" },
      (dal) =>
        dal.unaudited.auditLog.findMany({
          where: { action: "ACCESS_DENIED", entity: "Member" },
        }),
    );

    assert.ok(denied.length >= 1, "denied access left no trail");
    assert.equal(denied[0].actorEmail, DRIVER_A.email);
  });

  it("refuses a driver who tries to open a case file", async () => {
    await assert.rejects(
      withActor(driverA, { purpose: "collection prep", route: "/cases" }, (dal) =>
        dal.cases.byId(CASE_A),
      ),
      AccessDeniedError,
    );
  });

  it("lets a driver read collection jobs", async () => {
    await withActor(ownerA, firstCall, (dal) =>
      dal.cases.openFromFirstCall({
        deceased: { fullName: "For Driver" },
        informant: {
          fullName: "Caller",
          phone: "+27821111111",
          contactConsent: true,
          marketingConsent: false,
        },
        collection: { collectFrom: "Hospital", deliverTo: "Parlour" },
      }),
    );

    const jobs = await withActor(
      driverA,
      { purpose: "morning collection run", route: "/collections" },
      (dal) => dal.collectionJobs.list(),
    );

    assert.ok(jobs.length >= 1);
  });
});

describe("the member whose cover a funeral is under", () => {
  const caseFile = { purpose: "link a funeral case to the member whose cover it is under", route: `/cases/${CASE_A}` };
  const inspect = { purpose: "test harness inspecting the trail" };

  /** Updates of the case, oldest first, with what each one recorded. */
  async function caseUpdates() {
    return withActor(ownerA, inspect, (dal) =>
      dal.unaudited.auditLog.findMany({
        where: { action: "UPDATE", entity: "Case", entityId: CASE_A },
        orderBy: { at: "asc" },
      }),
    );
  }

  async function caseMember(): Promise<string | null> {
    const row = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.case.findUnique({ where: { id: CASE_A }, select: { memberId: true } }),
    );
    return row?.memberId ?? null;
  }

  it("links a funeral case to the member whose cover it is under, and holds that family", async () => {
    await withActor(ownerA, caseFile, (dal) => dal.cases.linkMember(CASE_A, "  A-0001 "));

    assert.equal(await caseMember(), MEMBER_A);
    // The database's own answer, the one the guards ask before anything is
    // placed in the member's app.
    const reason = await withActor(ownerA, inspect, (dal) => holdReason(dal.unaudited, TENANT_A.id, MEMBER_A));
    assert.equal(reason, "CASE_OPEN");
    const updates = await caseUpdates();
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].meta, { memberId: MEMBER_A });
    assert.equal(updates[0].purpose, caseFile.purpose);
  });

  it("links a case to a claim's member when a claim is opened against it and nobody linked it", async () => {
    const slaDueAt = new Date(Date.now() + 7 * 86_400_000);
    await withActor(ownerA, { purpose: "open a claim", route: "/book" }, (dal) =>
      dal.members.openClaim(MEMBER_A, { slaDueAt, caseId: CASE_A }),
    );
    assert.equal(await caseMember(), MEMBER_A);
    assert.deepEqual((await caseUpdates()).map((row) => row.meta), [{ memberId: MEMBER_A, by: "claim" }]);

    // A case already linked to somebody keeps them. One member per case, and
    // which one is a person's choice on the case file, not a claim's.
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lindiwe Mokoena" });
    await withActor(ownerA, { purpose: "open a claim", route: "/book" }, (dal) =>
      dal.members.openClaim(MEMBER_A2, { slaDueAt, caseId: CASE_A }),
    );
    assert.equal(await caseMember(), MEMBER_A);
    assert.equal((await caseUpdates()).length, 1);
  });

  it("will not link a member of another parlour", async () => {
    // B-0001 is on parlour B's book. Parlour A cannot see it, and is told
    // only what it would be told of a number nobody has.
    await assert.rejects(
      withActor(ownerA, caseFile, (dal) => dal.cases.linkMember(CASE_A, "B-0001")),
      { message: "No member on this parlour's book has that membership number." },
    );
    await assert.rejects(
      withActor(ownerA, caseFile, (dal) => dal.cases.linkMember(CASE_A, "   ")),
      { message: "Type the membership number." },
    );
    assert.equal(await caseMember(), null);
  });

  it("records whom the case is linked to when the case file is read", async () => {
    const reads = () =>
      withActor(ownerA, inspect, (dal) =>
        dal.unaudited.auditLog.findMany({
          where: { action: "READ", entity: "Case", entityId: CASE_A },
          orderBy: { at: "asc" },
        }),
      );
    const opened = { purpose: "open case file", route: `/cases/${CASE_A}` };

    const before = await withActor(ownerA, opened, (dal) => dal.cases.byId(CASE_A));
    assert.equal(before?.member, null);
    assert.deepEqual((await reads()).map((row) => row.meta), [
      { found: true, memberId: null, informantMemberId: null },
    ]);

    await withActor(ownerA, caseFile, (dal) => dal.cases.linkMember(CASE_A, "A-0001"));
    const after = await withActor(ownerA, opened, (dal) => dal.cases.byId(CASE_A));
    assert.deepEqual(after?.member, { id: MEMBER_A, fullName: "Thandi Mokoena", membershipNo: "A-0001" });
    const metas = (await reads()).map((row) => row.meta as { memberId: string | null });
    assert.equal(metas.length, 2);
    assert.deepEqual(
      metas.filter((meta) => meta.memberId === MEMBER_A),
      [{ found: true, memberId: MEMBER_A, informantMemberId: null }],
    );

    await withActor(ownerA, caseFile, (dal) => dal.cases.unlinkMember(CASE_A));
    assert.equal(await caseMember(), null);
    assert.ok((await caseUpdates()).some((row) => isDeepStrictEqual(row.meta, { memberId: null })));
  });

  it("holds a family whose funeral case is open out of the month's reminders", async () => {
    // On cover and owing this month, so the reminder list names them. They
    // gave no number, which on its own would hold them for that.
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000 WHERE "id" = $1`, [MEMBER_A]),
    );
    const period = parlourDayOf(new Date()).slice(0, 7);
    const reminders = { purpose: "prepare the month's reminders", route: "/messages" };
    const reasonFor = async () => {
      const { lines } = await withActor(ownerA, reminders, (dal) => dal.messages.reminders(period));
      const line = lines.find((row) => row.memberId === MEMBER_A);
      return line?.outcome === "HELD" ? line.reason : line?.outcome;
    };

    assert.equal(await reasonFor(), "NO_NUMBER");
    await withActor(ownerA, caseFile, (dal) => dal.cases.linkMember(CASE_A, "A-0001"));
    assert.equal(await reasonFor(), "CASE_OPEN");
  });
});

describe("an informant who is one of the parlour's members", () => {
  const caseFile = { purpose: "link a funeral case's informant to their own cover", route: `/cases/${CASE_A}` };
  const inspect = { purpose: "test harness inspecting the trail" };
  let informantId: string;

  beforeEach(async () => {
    // On cover, so "not on cover" is not the answer before anything holds
    // them. The informant carries the member's own name and a number: if
    // anything matched an informant to the book by either, it would show.
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000 WHERE "id" = $1`, [MEMBER_A]),
    );
    informantId = await addFixtureInformant(TENANT_A.id, CASE_A, { name: "Thandi Mokoena" });
  });

  const hold = () =>
    withActor(ownerA, inspect, (dal) => holdReason(dal.unaudited, TENANT_A.id, MEMBER_A));

  async function informantMember(): Promise<string | null> {
    const row = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.informant.findUnique({ where: { id: informantId }, select: { memberId: true } }),
    );
    return row?.memberId ?? null;
  }

  async function informantUpdates() {
    return withActor(ownerA, inspect, (dal) =>
      dal.unaudited.auditLog.findMany({
        where: { action: "UPDATE", entity: "Informant", entityId: informantId },
        orderBy: { at: "asc" },
      }),
    );
  }

  it("holds nobody for an informant who has a member's name until a person links them", async () => {
    assert.equal(await hold(), null);
    assert.equal(await informantMember(), null);
  });

  it("holds the member a person linked as the informant, though the funeral is not on their cover", async () => {
    await withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "  A-0001 "));

    assert.equal(await informantMember(), MEMBER_A);
    assert.equal(await hold(), "CASE_OPEN");
    // The case still names no member: the funeral is not paid from their policy.
    const kase = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.case.findUnique({ where: { id: CASE_A }, select: { memberId: true } }),
    );
    assert.equal(kase?.memberId, null);
  });

  it("records the link as made, and nothing else: no name, number or membership number", async () => {
    await withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "A-0001"));
    await withActor(ownerA, caseFile, (dal) => dal.cases.unlinkInformant(CASE_A));

    const updates = await informantUpdates();
    assert.deepEqual(
      updates.map((row) => [row.meta, row.purpose, row.actorId]),
      [
        [{ linked: true }, caseFile.purpose, USER_A.id],
        [{ linked: false }, caseFile.purpose, USER_A.id],
      ],
    );
    const trail = await withActor(ownerA, inspect, (dal) => dal.unaudited.auditLog.findMany());
    assert.doesNotMatch(JSON.stringify(trail), /Thandi|Mokoena|A-0001|821110000/);
  });

  it("releases the hold when the link is taken off", async () => {
    await withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "A-0001"));
    assert.equal(await hold(), "CASE_OPEN");

    await withActor(ownerA, caseFile, (dal) => dal.cases.unlinkInformant(CASE_A));
    assert.equal(await informantMember(), null);
    assert.equal(await hold(), null);
  });

  it("holds the member's premium reminder while they arrange the funeral", async () => {
    const period = parlourDayOf(new Date()).slice(0, 7);
    const reminders = { purpose: "prepare the month's reminders", route: "/messages" };
    const reasonFor = async () => {
      const { lines } = await withActor(ownerA, reminders, (dal) => dal.messages.reminders(period));
      const line = lines.find((row) => row.memberId === MEMBER_A);
      return line?.outcome === "HELD" ? line.reason : line?.outcome;
    };

    // No number on record, which holds the reminder for that alone.
    assert.equal(await reasonFor(), "NO_NUMBER");
    await withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "A-0001"));
    assert.equal(await reasonFor(), "CASE_OPEN");
  });

  it("lets only a role that may edit the case file link or unlink, and records a refusal against the case", async () => {
    await assert.rejects(
      withActor(driverA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "A-0001")),
      AccessDeniedError,
    );
    await withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "A-0001"));
    await assert.rejects(
      withActor(driverA, caseFile, (dal) => dal.cases.unlinkInformant(CASE_A)),
      AccessDeniedError,
    );
    assert.equal(await informantMember(), MEMBER_A);

    const denied = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.auditLog.findMany({ where: { action: "ACCESS_DENIED", actorId: DRIVER_A.id } }),
    );
    assert.deepEqual(
      denied.map((row) => [row.entity, row.entityId]),
      [
        ["Case", CASE_A],
        ["Case", CASE_A],
      ],
    );
    // A staff member may: the same roles that edit the case file.
    const staffA: Actor = { ...ownerA, role: "STAFF" };
    await withActor(staffA, caseFile, (dal) => dal.cases.unlinkInformant(CASE_A));
    assert.equal(await informantMember(), null);
  });

  it("never links a membership number from another parlour, and says only what it says of a number nobody has", async () => {
    // B-0001 is on parlour B's book. Row-level security hides it from
    // parlour A, which is told what it would be told of a number nobody has.
    await assert.rejects(
      withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "B-0001")),
      { message: "No member on this parlour's book has that membership number." },
    );
    await assert.rejects(
      withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "A-9999")),
      { message: "No member on this parlour's book has that membership number." },
    );
    await assert.rejects(
      withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "   ")),
      { message: "Type the membership number." },
    );
    assert.equal(await informantMember(), null);
    assert.deepEqual(await informantUpdates(), []);
  });

  it("is refused by the database when a link names another parlour's member, whatever the application sends", async () => {
    // The key names the parlour with the member, so a write that skipped
    // the number lookup still cannot point parlour A's informant at
    // parlour B's member.
    await assert.rejects(
      withActor(ownerA, inspect, (dal) =>
        dal.unaudited.informant.update({ where: { id: informantId }, data: { memberId: MEMBER_B } }),
      ),
      /Informant_tenantId_memberId_fkey|Foreign key constraint/,
    );
    assert.equal(await informantMember(), null);
  });

  it("will not link the informant of another parlour's case", async () => {
    const informantB = await addFixtureInformant(TENANT_B.id, CASE_B, { name: "Sipho Ndlovu" });
    await assert.rejects(
      withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_B, "A-0001")),
      { message: "This case has no informant on file." },
    );
    const row = await withActor(ownerB, inspect, (dal) =>
      dal.unaudited.informant.findUnique({ where: { id: informantB }, select: { memberId: true } }),
    );
    assert.equal(row?.memberId, null);
  });

  it("shows on the case file whom the informant is on the book, with the parlour's hold days, and records the read by id", async () => {
    const opened = { purpose: "open case file", route: `/cases/${CASE_A}` };
    await withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "A-0001"));

    const file = await withActor(ownerA, opened, (dal) => dal.cases.byId(CASE_A));
    assert.deepEqual(file?.informant?.member, { id: MEMBER_A, fullName: "Thandi Mokoena", membershipNo: "A-0001" });
    assert.equal(file?.holdDays, 30);
    const reads = await withActor(ownerA, inspect, (dal) =>
      dal.unaudited.auditLog.findMany({ where: { action: "READ", entity: "Case", entityId: CASE_A } }),
    );
    assert.deepEqual(
      reads.map((row) => row.meta),
      [{ found: true, memberId: null, informantMemberId: MEMBER_A }],
    );
  });
});
