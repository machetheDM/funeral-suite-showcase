/**
 * What the claim checks and a case file's book leads read, against the real
 * database, with two parlours: nothing found crosses from one to the other,
 * every read is in the audit trail, and nothing is linked by a name.
 *
 *   npx tsx --test src/lib/db/claim-checks.test.ts
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  CASE_A,
  DRIVER_A,
  MEMBER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";

const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const driver: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const context = { purpose: "test: claim checks and book leads", route: "/book" };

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

/** Parlour B has a member with the same name as parlour A's deceased, Nomsa Mokoena. */
async function sameNameNextDoor(): Promise<void> {
  await asOperator(TENANT_B.id, (q) =>
    q(
      `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES (gen_random_uuid(), $1, 'B-0002', 'Nomsa Mokoena')`,
      [TENANT_B.id],
    ),
  );
}

describe("a case file's leads on the book", () => {
  it("finds the deceased on a cover in this parlour by name, and never in another parlour", async () => {
    await sameNameNextDoor();
    await withActor(owner, context, (dal) => dal.members.addDependant(MEMBER_A, { fullName: "Nomsa Mokoena", relation: "PARENT" }));
    const leads = await withActor(owner, context, (dal) => dal.cases.bookLeads(CASE_A));
    assert.equal(leads.onCover.length, 1);
    assert.equal(leads.onCover[0].memberId, MEMBER_A);
    assert.equal(leads.onCover[0].relation, "PARENT");
    // A lead links nothing: the case still names no member.
    const { rows } = await asOperator(TENANT_A.id, (q) => q(`SELECT "memberId" FROM "Case" WHERE "id" = $1`, [CASE_A]));
    assert.equal(rows[0].memberId, null);
  });

  it("finds another case file with the same ID number, and records the read", async () => {
    await withActor(owner, context, (dal) =>
      dal.cases.correctDeceased(CASE_A, {
        idNumber: "8001015009087",
        idNumberNotSouthAfrican: false,
        dateOfDeath: new Date("2026-10-30T00:00:00Z"),
        placeOfDeath: "Philadelphia Hospital",
      }),
    );
    const second = await withActor(owner, context, (dal) =>
      dal.cases.openFromFirstCall({
        deceased: { fullName: "N. Mokoena", idNumber: "800101 5009 087" },
        informant: { fullName: "Lerato Mokoena", phone: "0820000001", contactConsent: true, marketingConsent: false },
        collection: { collectFrom: "Philadelphia Hospital", deliverTo: "Cold room" },
      }),
    );
    const leads = await withActor(owner, context, (dal) => dal.cases.bookLeads(second.id));
    assert.deepEqual(leads.sameDeceased.map((lead) => [lead.caseId, lead.why]), [[CASE_A, "ID_NUMBER"]]);
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'Case' AND "entityId" = $1 AND "action" = 'READ' AND "meta" ? 'bookLeads'`, [second.id]),
    );
    assert.equal(rows.length, 1);
  });

  it("is closed to a driver", async () => {
    await assert.rejects(withActor(driver, context, (dal) => dal.cases.bookLeads(CASE_A)), AccessDeniedError);
  });
});

describe("the death certificate's details, added later", () => {
  it("saves the ID number, date and place, and records which fields changed and not to what", async () => {
    await withActor(owner, context, (dal) =>
      dal.cases.correctDeceased(CASE_A, {
        idNumber: "8001015009087",
        idNumberNotSouthAfrican: false,
        dateOfDeath: new Date("2026-10-30T00:00:00Z"),
        placeOfDeath: "  ",
      }),
    );
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "idNumber", "dateOfDeath"::text AS day, "placeOfDeath" FROM "Deceased" WHERE "caseId" = $1`, [CASE_A]),
    );
    assert.deepEqual(rows[0], { idNumber: "8001015009087", day: "2026-10-30", placeOfDeath: null });
    const audit = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'Deceased' AND "action" = 'UPDATE'`),
    );
    assert.equal(audit.rows.length, 1);
    assert.doesNotMatch(JSON.stringify(audit.rows[0].meta), /8001015009087/);
  });

  it("refuses an ID number that fails the check, and a day after today", async () => {
    await assert.rejects(
      withActor(owner, context, (dal) =>
        dal.cases.correctDeceased(CASE_A, { idNumber: "8001015009088", idNumberNotSouthAfrican: false, dateOfDeath: null, placeOfDeath: "" }),
      ),
      /check/,
    );
    await assert.rejects(
      withActor(owner, context, (dal) =>
        dal.cases.correctDeceased(CASE_A, {
          idNumber: "",
          idNumberNotSouthAfrican: false,
          dateOfDeath: new Date(Date.now() + 3 * 86_400_000),
          placeOfDeath: "",
        }),
      ),
    );
  });
});

describe("what a claim is checked against", () => {
  it("reads everyone ever on the cover and the funeral the claim names, in this parlour only", async () => {
    const person = await withActor(owner, context, (dal) =>
      dal.members.addDependant(MEMBER_A, { fullName: "Nomsa Mokoena", relation: "PARENT" }),
    );
    await withActor(owner, context, (dal) => dal.members.removeDependant(MEMBER_A, person.id));
    const claim = await withActor(owner, context, (dal) =>
      dal.members.openClaim(MEMBER_A, { slaDueAt: new Date(Date.now() + 86_400_000), caseId: CASE_A }),
    );
    const evidence = await withActor(owner, context, (dal) => dal.members.claimEvidence(MEMBER_A));
    assert.equal(evidence.people.length, 1);
    assert.notEqual(evidence.people[0].removedAt, null);
    assert.equal(evidence.funerals[claim.id].deceased?.fullName, "Nomsa Mokoena");
    assert.deepEqual(evidence.funerals[claim.id].alsoClaimedOn, []);
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT 1 FROM "AuditLog" WHERE "entity" = 'Case' AND "entityId" = $1 AND "meta"->>'for' = 'claim checks'`, [CASE_A]),
    );
    assert.equal(rows.length, 1);
  });
});
