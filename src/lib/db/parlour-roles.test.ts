/**
 * The owner names roles and ticks what each opens; the data layer refuses
 * the rest, and the database keeps a role from promoting anybody.
 *
 *   npx tsx --test src/lib/db/parlour-roles.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { withActor } from "./dal";
import { AccessDeniedError } from "./authorize";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  CASE_A,
  DRIVER_A,
  MEMBER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const purpose = { purpose: "test parlour roles", route: "/account" };
const password = "role-test-password-12";

/** Adds a person with the role and returns them as an actor, as requireActor would before reading their role. */
async function personWith(roleId: string, email: string): Promise<Actor> {
  const created = await withActor(ownerA, purpose, (dal) =>
    dal.account.addColleague({ name: "Mpho Sebola", email, role: "STAFF", roleId, password }),
  );
  // The actor carries no areas on purpose: withActor must read them from
  // the person's row, whatever the caller hands it.
  return { userId: created.id, tenantId: TENANT_A.id, email, role: "STAFF" };
}

async function deniedRows(actorId: string): Promise<Array<{ entity: string; meta: Record<string, unknown> | null }>> {
  return asOperator(TENANT_A.id, async (q) => {
    const { rows } = await q(
      `SELECT entity, meta FROM "AuditLog" WHERE "actorId" = $1 AND action = 'ACCESS_DENIED' ORDER BY at`,
      [actorId],
    );
    return rows as Array<{ entity: string; meta: Record<string, unknown> | null }>;
  });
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

describe("a role the owner made", () => {
  it("opens the funerals it ticks and refuses the book it does not, in the data layer, with the area in the trail", async () => {
    const { id: roleId } = await withActor(ownerA, purpose, (dal) =>
      dal.roles.create({ name: "Mortuary attendant", level: "STAFF", areas: ["cases", "cold_room"] }),
    );
    const attendant = await personWith(roleId, "attendant@test-parlour-a.invalid");

    const kase = await withActor(attendant, purpose, (dal) => dal.cases.byId(CASE_A));
    assert.equal(kase?.id, CASE_A);

    await assert.rejects(() => withActor(attendant, purpose, (dal) => dal.members.byId(MEMBER_A)), AccessDeniedError);
    await assert.rejects(() => withActor(attendant, purpose, (dal) => dal.access.require("book")), AccessDeniedError);

    const denied = await deniedRows(attendant.userId);
    assert.equal(denied.length, 2);
    assert.equal(denied[0].entity, "Member");
    assert.equal(denied[0].meta?.area, "book");
  });

  it("takes effect on the person's next request when the owner unticks an area, with nobody signed out", async () => {
    const { id: roleId } = await withActor(ownerA, purpose, (dal) =>
      dal.roles.create({ name: "Front desk", level: "STAFF", areas: ["book", "cases"] }),
    );
    const desk = await personWith(roleId, "desk@test-parlour-a.invalid");
    assert.ok(await withActor(desk, purpose, (dal) => dal.members.byId(MEMBER_A)));

    await withActor(ownerA, purpose, (dal) => dal.roles.update(roleId, { name: "Front desk", level: "STAFF", areas: ["cases"] }));
    await assert.rejects(() => withActor(desk, purpose, (dal) => dal.members.byId(MEMBER_A)), AccessDeniedError);
  });

  it("only narrows: a staff-level role with every area ticked still cannot do what only a manager may", async () => {
    const { id: roleId } = await withActor(ownerA, purpose, (dal) =>
      dal.roles.create({
        name: "Everything",
        level: "STAFF",
        areas: ["overview", "intake", "cases", "cold_room", "collections", "book", "claims", "messages", "stock_fleet", "website"],
      }),
    );
    const person = await personWith(roleId, "everything@test-parlour-a.invalid");
    await assert.rejects(
      () => withActor(person, purpose, (dal) => dal.members.changePremium(MEMBER_A, { amountCents: 100, reason: "test" })),
      AccessDeniedError,
    );
    await assert.rejects(() => withActor(person, purpose, (dal) => dal.roles.list()), AccessDeniedError);
  });

  it("moves everybody holding a role to its new level when the owner changes it", async () => {
    const { id: roleId } = await withActor(ownerA, purpose, (dal) =>
      dal.roles.create({ name: "Bookkeeper", level: "STAFF", areas: ["book"] }),
    );
    const keeper = await personWith(roleId, "keeper@test-parlour-a.invalid");
    await withActor(ownerA, purpose, (dal) => dal.roles.update(roleId, { name: "Bookkeeper", level: "ADMIN", areas: ["book"] }));
    const level = await asOperator(TENANT_A.id, async (q) =>
      (await q(`SELECT role FROM "User" WHERE id = $1`, [keeper.userId])).rows[0]?.role,
    );
    assert.equal(level, "ADMIN");
  });

  it("refuses removing a role somebody holds, and a second role of the same name in any case", async () => {
    const { id: roleId } = await withActor(ownerA, purpose, (dal) =>
      dal.roles.create({ name: "Receptionist", level: "STAFF", areas: ["book"] }),
    );
    await personWith(roleId, "reception@test-parlour-a.invalid");
    await assert.rejects(() => withActor(ownerA, purpose, (dal) => dal.roles.remove(roleId)), /still given to somebody/);
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.roles.create({ name: "receptionist ", level: "STAFF", areas: ["cases"] })),
      /already has a role with that name/,
    );
  });

  it("cannot be given to the owner, nor be another parlour's, whatever the page sends", async () => {
    const { id: roleB } = await withActor(ownerB, purpose, (dal) =>
      dal.roles.create({ name: "Other parlour's role", level: "STAFF", areas: ["book"] }),
    );
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.account.setColleagueRole(DRIVER_A.id, roleB)),
      /not one of this parlour's/,
    );
    const { id: roleA } = await withActor(ownerA, purpose, (dal) =>
      dal.roles.create({ name: "Driver's mate", level: "STAFF", areas: ["collections"] }),
    );
    await assert.rejects(() => withActor(ownerA, purpose, (dal) => dal.account.setColleagueRole(USER_A.id, roleA)), /owner/);

    // Below the data layer: the database refuses an owner with a role, a
    // role at the owner's level, and a role id from parlour B.
    await assert.rejects(
      () => asOperator(TENANT_A.id, (q) => q(`UPDATE "User" SET "parlourRoleId" = $1 WHERE id = $2`, [roleA, USER_A.id])),
      /owner/,
    );
    await assert.rejects(
      () =>
        asOperator(TENANT_A.id, (q) =>
          q(`INSERT INTO "ParlourRole" (id, "tenantId", name, level, areas) VALUES (gen_random_uuid(), $1, 'Boss', 'OWNER', ARRAY['book'])`, [
            TENANT_A.id,
          ]),
        ),
      /ParlourRole_level_office/,
    );
    await assert.rejects(
      () => asOperator(TENANT_A.id, (q) => q(`UPDATE "User" SET "parlourRoleId" = $1 WHERE id = $2`, [roleB, DRIVER_A.id])),
      /not one of this parlour's/,
    );
  });

  it("puts the role a driver is given on the role's level, and back to opening everything when it is taken away", async () => {
    const { id: roleId } = await withActor(ownerA, purpose, (dal) =>
      dal.roles.create({ name: "Collections and cold room", level: "STAFF", areas: ["collections", "cold_room"] }),
    );
    await withActor(ownerA, purpose, (dal) => dal.account.setColleagueRole(DRIVER_A.id, roleId));
    const staffNow: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "STAFF" };
    await assert.rejects(() => withActor(staffNow, purpose, (dal) => dal.members.byId(MEMBER_A)), AccessDeniedError);
    await withActor(ownerA, purpose, (dal) => dal.account.setColleagueRole(DRIVER_A.id, null));
    assert.ok(await withActor(staffNow, purpose, (dal) => dal.members.byId(MEMBER_A)));
  });
});
