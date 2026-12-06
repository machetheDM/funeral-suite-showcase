/**
 * The paper book's import against the real database, with two parlours:
 * what is written lands in this parlour only, nothing is written that the
 * person was not shown, the same sheet twice doubles nobody, every row is
 * in the audit trail under the import, a trial parlour takes no real book,
 * and only the owner or an admin may do it.
 *
 *   npx tsx --test src/lib/db/book-import.test.ts
 */
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { isRefusal } from "@/lib/refusal";
import { parlourDayOf } from "@/lib/parlour-time";
import {
  DRIVER_A,
  TENANT_A,
  TENANT_B,
  TENANT_T,
  USER_A,
  USER_T,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTrialFixture,
  seedTwoTenants,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const staffA: Actor = { ...ownerA, role: "STAFF" };
const driver: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const ownerT: Actor = { userId: USER_T.id, tenantId: TENANT_T.id, email: USER_T.email, role: "OWNER" };
const context = { purpose: "test: the paper book import", route: "/book/import" };

const thisMonth = parlourDayOf(new Date()).slice(0, 7);

const SHEET = [
  "Membership number,Name,Relation,Monthly premium,Cover started,Paid up to",
  `P-0101,Lerato Maredi,Member,150.00,2019/03/01,${thisMonth}`,
  ",Thabo Maredi,Spouse,,,",
  ",Neo Maredi,Child,,,",
  "P-0102,Sello Phasha,Member,120.00,2021/07/15,",
  "P-0103,Mpho Mabena,Member,100.00,,",
  ",Karabo Mabena,Cousin twice removed,,,",
].join("\n");

const count = (tenantId: string, sql: string, params: unknown[] = []) =>
  asOperator(tenantId, async (q) => Number((await q(sql, params)).rows[0].n));

beforeEach(async () => {
  await seedTwoTenants();
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("bringing the paper book in", () => {
  it("previews without writing, holding back the policy with a mistake", async () => {
    const preview = await withActor(ownerA, context, (dal) => dal.bookImport.preview(SHEET));
    assert.ok(!("error" in preview));
    assert.deepEqual(
      preview.policies.map((policy) => policy.membershipNo),
      ["P-0101", "P-0102"],
    );
    assert.equal(preview.refused[0].membershipNo, "P-0103");
    assert.equal(await count(TENANT_A.id, `SELECT count(*) AS n FROM "Member" WHERE "membershipNo" LIKE 'P-%'`), 0);
  });

  it("writes the policies shown into this parlour only, with family, cover start and the months paid", async () => {
    const written = await withActor(ownerA, context, (dal) => dal.bookImport.write(SHEET, { policies: ["P-0101", "P-0102"] }));
    assert.equal(written.policies, 2);
    assert.equal(written.people, 4);
    assert.ok(written.premiums >= 2);

    assert.equal(await count(TENANT_A.id, `SELECT count(*) AS n FROM "Member" WHERE "membershipNo" LIKE 'P-%'`), 2);
    assert.equal(await count(TENANT_B.id, `SELECT count(*) AS n FROM "Member" WHERE "membershipNo" LIKE 'P-%'`), 0);
    assert.equal(
      await count(TENANT_A.id, `SELECT count(*) AS n FROM "Dependant" d JOIN "Member" m ON m.id = d."memberId" WHERE m."membershipNo" = 'P-0101'`),
      2,
    );
    const started = await asOperator(TENANT_A.id, async (q) =>
      (await q(`SELECT "coverStartedOn"::text AS d FROM "Member" WHERE "membershipNo" = 'P-0101'`)).rows[0].d,
    );
    assert.equal(started, "2019-03-01");
    assert.equal(
      await count(
        TENANT_A.id,
        `SELECT count(*) AS n FROM "PremiumEvent" p JOIN "Member" m ON m.id = p."memberId"
         WHERE m."membershipNo" = 'P-0101' AND p."period" = $1 AND p."method" = 'OTHER' AND p."amountCents" = 15000`,
        [thisMonth],
      ),
      1,
    );
    // No receipt for a month paid on paper.
    assert.equal(await count(TENANT_A.id, `SELECT count(*) AS n FROM "MemberMessage"`), 0);
  });

  it("puts every row in the audit trail under the import that wrote it", async () => {
    const written = await withActor(ownerA, context, (dal) => dal.bookImport.write(SHEET, { policies: ["P-0101", "P-0102"] }));
    const rows = await count(
      TENANT_A.id,
      `SELECT count(*) AS n FROM "AuditLog" WHERE "action" = 'CREATE' AND "meta"->>'import' = $1 AND "entityId" IS NOT NULL`,
      [written.importId],
    );
    assert.equal(rows, written.people + written.premiums);
    const sheetWords = await count(TENANT_A.id, `SELECT count(*) AS n FROM "AuditLog" WHERE "meta"::text LIKE '%Maredi%'`);
    assert.equal(sheetWords, 0, "the trail keeps the sheet's fingerprint, never its words");
  });

  it("writes nothing when the book changed since the preview", async () => {
    await asOperator(TENANT_A.id, (q) =>
      q(`INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES (gen_random_uuid(), $1, 'P-0102', 'Sello Phasha')`, [
        TENANT_A.id,
      ]),
    );
    await assert.rejects(
      withActor(ownerA, context, (dal) => dal.bookImport.write(SHEET, { policies: ["P-0101", "P-0102"] })),
      (error) => isRefusal(error) && /changed since the preview/.test(error.message),
    );
    assert.equal(await count(TENANT_A.id, `SELECT count(*) AS n FROM "Member" WHERE "membershipNo" = 'P-0101'`), 0);
  });

  it("doubles nobody when the same sheet comes back corrected", async () => {
    await withActor(ownerA, context, (dal) => dal.bookImport.write(SHEET, { policies: ["P-0101", "P-0102"] }));
    const corrected = SHEET.replace("Cousin twice removed", "Other");
    const preview = await withActor(ownerA, context, (dal) => dal.bookImport.preview(corrected));
    assert.ok(!("error" in preview));
    assert.deepEqual(
      preview.policies.map((policy) => policy.membershipNo),
      ["P-0103"],
    );
    assert.equal(preview.onBook.length, 2);
    await withActor(ownerA, context, (dal) => dal.bookImport.write(corrected, { policies: ["P-0103"] }));
    assert.equal(await count(TENANT_A.id, `SELECT count(*) AS n FROM "Member" WHERE "membershipNo" LIKE 'P-%'`), 3);
  });

  it("is the owner's or an admin's, not the desk's or a driver's", async () => {
    for (const actor of [staffA, driver]) {
      await assert.rejects(
        withActor(actor, context, (dal) => dal.bookImport.preview(SHEET)),
        (error) => error instanceof AccessDeniedError,
      );
    }
  });

  it("takes no real book into a trial parlour", async () => {
    await seedTrialFixture();
    await assert.rejects(
      withActor(ownerT, context, (dal) => dal.bookImport.preview(SHEET)),
      (error) => isRefusal(error) && /trial parlour/.test(error.message),
    );
  });
});
