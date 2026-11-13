/**
 * Correcting how somebody on a member's cover is recorded, against the
 * real database.
 *
 *   npx tsx --test src/lib/db/dependant-correction.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  DRIVER_A,
  MEMBER_A,
  MEMBER_A2,
  TENANT_A,
  USER_A,
  addFixtureMember,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";

const staff: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "STAFF" };
const driver: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const context = { purpose: "test: correcting a person on a cover", route: "/book" };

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

async function addPerson(memberId = MEMBER_A) {
  return withActor(staff, context, (dal) =>
    dal.members.addDependant(memberId, { fullName: "Lesego Maphut", relation: "CHILD" }),
  );
}

describe("correcting a person on the cover", () => {
  it("corrects the name and relation, and records which fields changed and not to what", async () => {
    const person = await addPerson();
    const row = await withActor(staff, context, (dal) =>
      dal.members.correctDependant(MEMBER_A, person.id, { fullName: "  Lesego Maphutha ", relation: "SPOUSE" }),
    );
    assert.equal(row.fullName, "Lesego Maphutha");
    assert.equal(row.relation, "SPOUSE");
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'Dependant' AND "entityId" = $1 AND "action" = 'UPDATE'`, [
        person.id,
      ]),
    );
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].meta, { memberId: MEMBER_A, corrected: "fullName,relation" });
    assert.doesNotMatch(JSON.stringify(rows[0].meta), /Maphutha/);
  });

  it("writes nothing when nothing changed", async () => {
    const person = await addPerson();
    await withActor(staff, context, (dal) =>
      dal.members.correctDependant(MEMBER_A, person.id, { fullName: "Lesego Maphut", relation: "CHILD" }),
    );
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT 1 FROM "AuditLog" WHERE "entity" = 'Dependant' AND "entityId" = $1 AND "action" = 'UPDATE'`, [
        person.id,
      ]),
    );
    assert.equal(rows.length, 0);
  });

  it("refuses a blank name, somebody already off the cover, and another member's person", async () => {
    const person = await addPerson();
    await assert.rejects(
      withActor(staff, context, (dal) =>
        dal.members.correctDependant(MEMBER_A, person.id, { fullName: " ", relation: "CHILD" }),
      ),
      /name is required/,
    );
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Second Holder" });
    await assert.rejects(
      withActor(staff, context, (dal) =>
        dal.members.correctDependant(MEMBER_A2, person.id, { fullName: "Somebody", relation: "CHILD" }),
      ),
      /not on this member's cover/,
    );
    await withActor(staff, context, (dal) => dal.members.removeDependant(MEMBER_A, person.id));
    await assert.rejects(
      withActor(staff, context, (dal) =>
        dal.members.correctDependant(MEMBER_A, person.id, { fullName: "Somebody", relation: "CHILD" }),
      ),
      /come off this cover/,
    );
  });

  it("refuses a driver", async () => {
    const person = await addPerson();
    await assert.rejects(
      withActor(driver, context, (dal) =>
        dal.members.correctDependant(MEMBER_A, person.id, { fullName: "Somebody", relation: "CHILD" }),
      ),
      AccessDeniedError,
    );
  });
});
