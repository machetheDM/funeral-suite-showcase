/**
 * Places for the collection run (migration 20261029090000), against the
 * real database: kept once per parlour and corrected in place, held to
 * southern Africa, never seen by another parlour, never deleted, and a
 * lookup counted and recorded before anything is sent.
 *
 *   npx tsx --test src/lib/db/known-places.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  DRIVER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";
import { PLACE_PROBLEMS } from "@/lib/routing/places";

const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const driver: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const context = { purpose: "test: placing a collection", route: "/collections" };

const HOSPITAL = "Philadelphia Hospital, Dennilton";
const PARLOUR_ADDRESS = "12 Main Road, Marble Hall";

let app: Pool;

before(async () => {
  app = appPool();
});

beforeEach(async () => {
  await seedTwoTenants();
  await asOperator(TENANT_A.id, (q) =>
    q(
      `INSERT INTO "TenantBranding" ("id", "tenantId", "legalName", "address", "phone")
       VALUES (gen_random_uuid(), $1, 'Parlour A', $2, '013 000 0000')`,
      [TENANT_A.id, PARLOUR_ADDRESS],
    ),
  );
});

after(async () => {
  await clearFixtures();
  await app.end();
  await closeAdminPool();
  await disconnect();
});

async function auditRows(action: string) {
  const { rows } = await asOperator(TENANT_A.id, (q) =>
    q(`SELECT "action", "actorId", "meta" FROM "AuditLog" WHERE "entity" = 'KnownPlace' AND "action" = $1`, [action]),
  );
  return rows;
}

describe("a place on the run", () => {
  it("is kept once, under the place as written, and a second placing corrects the same row", async () => {
    const first = await withActor(driver, context, (dal) =>
      dal.places.set({ name: `  ${HOSPITAL} `, latitude: -25.2931, longitude: 29.1658 }),
    );
    assert.deepEqual(first.point, { latitude: -25.2931, longitude: 29.1658 });
    assert.equal(first.source, "TYPED");
    assert.equal(first.matchedAs, null);

    const again = await withActor(owner, context, (dal) =>
      dal.places.set({ name: HOSPITAL.toUpperCase(), latitude: -25.29, longitude: 29.17 }),
    );
    assert.deepEqual(again.point, { latitude: -25.29, longitude: 29.17 });
    assert.equal(again.name, HOSPITAL, "the words it was first placed under");

    const { rows } = await asOperator(TENANT_A.id, (q) => q(`SELECT "placeKey", "setByUserId" FROM "KnownPlace"`));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].placeKey, "philadelphia hospital, dennilton");
    assert.equal(rows[0].setByUserId, USER_A.id);
    assert.deepEqual(
      (await auditRows("CREATE")).map((row) => [row.actorId, (row.meta as { source: string }).source]),
      [[DRIVER_A.id, "TYPED"]],
    );
    assert.equal((await auditRows("UPDATE")).length, 1);
  });

  it("is read back for the run with the parlour's own address, placed or not", async () => {
    const before = await withActor(owner, context, (dal) => dal.places.forRun([HOSPITAL, "Home, Ga-Masemola"]));
    assert.deepEqual(before.parlour, { name: PARLOUR_ADDRESS, place: null });
    assert.deepEqual(before.places, {});

    await withActor(owner, context, (dal) => dal.places.set({ name: PARLOUR_ADDRESS, latitude: -25.0, longitude: 29.3 }));
    await withActor(owner, context, (dal) => dal.places.set({ name: HOSPITAL, latitude: -25.2931, longitude: 29.1658 }));
    const after = await withActor(driver, context, (dal) => dal.places.forRun([HOSPITAL, "Home, Ga-Masemola"]));
    assert.deepEqual(after.parlour?.place?.point, { latitude: -25, longitude: 29.3 });
    assert.deepEqual(Object.keys(after.places).sort(), ["12 main road, marble hall", "philadelphia hospital, dennilton"]);
    assert.ok((await auditRows("READ")).length >= 2, "each read of the places is in the trail");
  });

  it("is refused outside southern Africa, with the numbers swapped, or with no words", async () => {
    await assert.rejects(
      withActor(owner, context, (dal) => dal.places.set({ name: HOSPITAL, latitude: 29.1658, longitude: -25.2931 })),
      { message: PLACE_PROBLEMS.swapped },
    );
    await assert.rejects(
      withActor(owner, context, (dal) => dal.places.set({ name: HOSPITAL, latitude: 51.5, longitude: -0.12 })),
      { message: PLACE_PROBLEMS.outside },
    );
    await assert.rejects(withActor(owner, context, (dal) => dal.places.set({ name: "  ", latitude: -25, longitude: 29 })), /in words/);
  });

  it("is held to southern Africa and a tidy key by the database too, and cannot be deleted", async () => {
    const insert = (key: string, lat: number, source = "TYPED", matched: string | null = null) =>
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "KnownPlace" ("id", "tenantId", "placeKey", "name", "latitude", "longitude", "source", "matchedAs", "setByUserId")
           VALUES (gen_random_uuid(), $1, $2, $2, $3, 29, $4, $5, $6)`,
          [TENANT_A.id, key, lat, source, matched, USER_A.id],
        ),
      );
    await assert.rejects(insert("london", 51.5), /KnownPlace_in_southern_africa/);
    await assert.rejects(insert("Capitals", -25), /KnownPlace_key_tidy/);
    await assert.rejects(insert("two  spaces", -25), /KnownPlace_key_tidy/);
    await assert.rejects(insert("looked up", -25, "LOOKED_UP", null), /KnownPlace_matched_when_looked_up/);
    await assert.rejects(insert("typed", -25, "TYPED", "something"), /KnownPlace_matched_when_looked_up/);
    await insert("a farm", -25);
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`DELETE FROM "KnownPlace"`)),
      /permission denied/,
    );
  });

  it("is not seen or overwritten by another parlour", async () => {
    await withActor(owner, context, (dal) => dal.places.set({ name: HOSPITAL, latitude: -25.2931, longitude: 29.1658 }));
    const theirs = await withActor(ownerB, context, (dal) => dal.places.forRun([HOSPITAL]));
    assert.deepEqual(theirs, { parlour: null, places: {} });
    await withActor(ownerB, context, (dal) => dal.places.set({ name: HOSPITAL, latitude: -24.0, longitude: 30.0 }));
    const ours = await withActor(owner, context, (dal) => dal.places.forRun([HOSPITAL]));
    assert.deepEqual(ours.places["philadelphia hospital, dennilton"].point, { latitude: -25.2931, longitude: 29.1658 });
    const { rows } = await asTenant(app, TENANT_B.id, (q) => q(`SELECT "latitude" FROM "KnownPlace"`));
    assert.equal(rows.length, 1);
  });
});

describe("looking a place up", () => {
  it("is recorded as words leaving the building before anything is sent, and the parlour's point is given to search near", async () => {
    await withActor(owner, context, (dal) => dal.places.set({ name: PARLOUR_ADDRESS, latitude: -25.0, longitude: 29.3 }));
    const allowed = await withActor(driver, context, (dal) => dal.places.allowLookup(HOSPITAL, 30));
    assert.deepEqual(allowed.near, { latitude: -25, longitude: 29.3 });
    const exports = await auditRows("EXPORT");
    assert.equal(exports.length, 1);
    assert.equal(exports[0].actorId, DRIVER_A.id);
    assert.doesNotMatch(JSON.stringify(exports[0].meta), /Philadelphia/, "the words are not in the trail");
  });

  it("is refused past the parlour's daily limit, counted from the trail", async () => {
    await withActor(owner, context, (dal) => dal.places.allowLookup(HOSPITAL, 2));
    await withActor(owner, context, (dal) => dal.places.allowLookup(HOSPITAL, 2));
    await assert.rejects(withActor(owner, context, (dal) => dal.places.allowLookup(HOSPITAL, 2)), /looked up 2 places today/);
    // Another parlour's day is its own.
    await withActor(ownerB, context, (dal) => dal.places.allowLookup(HOSPITAL, 2));
  });

  it("keeps what was found with what the service matched, which a typed correction then clears", async () => {
    const found = await withActor(owner, context, (dal) =>
      dal.places.keepLookedUp({
        name: HOSPITAL,
        latitude: -25.293055,
        longitude: 29.165785,
        matchedAs: "Philadelphia Hospital, Dennilton, Limpopo, South Africa",
      }),
    );
    assert.equal(found.source, "LOOKED_UP");
    assert.equal(found.matchedAs, "Philadelphia Hospital, Dennilton, Limpopo, South Africa");
    const corrected = await withActor(owner, context, (dal) => dal.places.set({ name: HOSPITAL, latitude: -25.2931, longitude: 29.1658 }));
    assert.equal(corrected.source, "TYPED");
    assert.equal(corrected.matchedAs, null);
    await assert.rejects(
      withActor(owner, context, (dal) => dal.places.keepLookedUp({ name: HOSPITAL, latitude: 40.7, longitude: -74, matchedAs: "New York" })),
      /outside southern Africa/,
    );
  });
});
