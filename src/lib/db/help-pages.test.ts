/**
 * The parlour's own pages for its members' assistant: who writes them, what
 * may be written, and who reads them. Only the owner writes; the wording is
 * held to the member app's rules; a member reads their own parlour's pages
 * and no other parlour's.
 *
 *   npx tsx --test src/lib/db/help-pages.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { HELP_PAGE_TITLE_TAKEN } from "./dal/help-pages";
import {
  appPool,
  asMember,
  clearFixtures,
  closeAdminPool,
  MEMBER_A,
  MEMBER_B,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const staffA: Actor = { ...ownerA, role: "STAFF" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const purpose = { purpose: "test the parlour's help pages", route: "/website/help" };

const CLAIM = { title: "How to claim", body: "Phone the office and bring the death certificate and your ID." };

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

describe("writing the parlour's pages", () => {
  it("lets the owner add, change and remove a page, and staff only read them", async () => {
    const page = await withActor(ownerA, purpose, (dal) => dal.helpPages.save(CLAIM));
    await withActor(ownerA, purpose, (dal) => dal.helpPages.save({ id: page.id, title: "How to claim", body: "Phone us first, day or night." }));
    const listed = await withActor(staffA, purpose, (dal) => dal.helpPages.list());
    assert.deepEqual(listed.map((row) => row.body), ["Phone us first, day or night."]);

    await assert.rejects(() => withActor(staffA, purpose, (dal) => dal.helpPages.save({ title: "Hours", body: "Always open, always." })), AccessDeniedError);
    await assert.rejects(() => withActor(staffA, purpose, (dal) => dal.helpPages.remove(page.id)), AccessDeniedError);

    await withActor(ownerA, purpose, (dal) => dal.helpPages.remove(page.id));
    assert.deepEqual(await withActor(ownerA, purpose, (dal) => dal.helpPages.list()), []);
  });

  it("refuses a page that says whether cover holds, offers something, or repeats a title", async () => {
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.helpPages.save({ title: "Missed months", body: "Miss three months and your policy has lapsed." })),
      /whether cover holds/,
    );
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.helpPages.save({ title: "Better cover", body: "Upgrade to the Extended plan today." })),
      /offers something/,
    );
    await withActor(ownerA, purpose, (dal) => dal.helpPages.save(CLAIM));
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.helpPages.save({ ...CLAIM, title: "HOW TO CLAIM " })),
      new RegExp(HELP_PAGE_TITLE_TAKEN.slice(0, 30)),
    );
  });

  it("keeps each parlour's pages its own, at the database, whatever the application asks", async () => {
    await withActor(ownerA, purpose, (dal) => dal.helpPages.save(CLAIM));
    assert.deepEqual(await withActor(ownerB, purpose, (dal) => dal.helpPages.list()), []);
    // The same title in another parlour is that parlour's own page.
    await withActor(ownerB, purpose, (dal) => dal.helpPages.save(CLAIM));
  });
});

describe("a member reading them", () => {
  it("reads their own parlour's pages and website words, and no other parlour's", async () => {
    await withActor(ownerA, purpose, (dal) => dal.helpPages.save(CLAIM));
    await withActor(ownerB, purpose, (dal) => dal.helpPages.save({ title: "Parlour B only", body: "Nothing a member of A may read." }));

    const seenByA = await asMember(appPool(), TENANT_A.id, MEMBER_A, async (q) => (await q(`SELECT title FROM "ParlourHelpPage"`)).rows);
    assert.deepEqual(seenByA, [{ title: "How to claim" }]);
    const seenByB = await asMember(appPool(), TENANT_B.id, MEMBER_B, async (q) => (await q(`SELECT title FROM "ParlourHelpPage"`)).rows);
    assert.deepEqual(seenByB, [{ title: "Parlour B only" }]);
    // No parlour named, nothing seen.
    const seenByNobody = await asMember(appPool(), null, MEMBER_A, async (q) => (await q(`SELECT title FROM "ParlourHelpPage"`)).rows);
    assert.deepEqual(seenByNobody, []);
  });

  it("cannot write a page", async () => {
    await assert.rejects(
      () =>
        asMember(appPool(), TENANT_A.id, MEMBER_A, (q) =>
          q(`INSERT INTO "ParlourHelpPage" ("id", "tenantId", "title", "body") VALUES (gen_random_uuid(), $1, 'Mine', 'A member wrote this page.')`, [TENANT_A.id]),
        ),
      /permission denied/,
    );
  });
});
