/**
 * A parlour's website beyond its letterhead: what the owner writes on
 * /website, who may write it, and what the public lookup lets out. Plans in
 * particular: listed only when the owner chose to, only with the line that
 * says who carries the cover, and only those still on offer. Funeral
 * notices too: a family page listed only because somebody in the family
 * asked, for thirty days, and never one the office has taken off or
 * withdrawn.
 *
 *   npx tsx --test src/lib/db/parlour-site-page.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { lookupParlourSitePage, lookupTributePage } from "@/lib/auth/lookups";
import { siteNoticeState, type SitePageInput } from "@/lib/parlour-site-page";
import { recordParlourSite } from "@/lib/parlour-site-record";
import {
  adminPool,
  appPool,
  CASE_A,
  CASE_B,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  DRIVER_A,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const staffA: Actor = { ...ownerA, role: "STAFF" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };

const purpose = { purpose: "test the parlour's website", route: "/website" };
const by = "Operator In Test";

const DISCLOSURE = "Underwritten by Example Life Ltd, an authorised financial services provider (FSP 00000).";

const PAGE: SitePageInput = {
  about: "A family parlour in Marble Hall.\n\nWe have served the town since 1998.",
  services: ["Collection day and night", "Our own cold room"],
  hours: ["Monday to Friday, 08:00 to 17:00"],
  languages: "Sepedi and English",
  answersDayAndNight: true,
  showPlans: false,
  plansDisclosure: null,
  theme: "navy",
};

async function setLetterhead(tenantId: string, legalName: string): Promise<void> {
  const client = await adminPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await client.query(
      `INSERT INTO "TenantBranding" ("id", "tenantId", "legalName", "address", "phone")
       VALUES (gen_random_uuid(), $1, $2, '12 Church Street, Marble Hall', '013 261 0000')
       ON CONFLICT ("tenantId") DO UPDATE SET "legalName" = EXCLUDED."legalName"`,
      [tenantId, legalName],
    );
    await client.query("COMMIT");
  } finally {
    client.release();
  }
}

async function publish(tenantId: string, domain: string): Promise<void> {
  await recordParlourSite({ action: "publish", tenantId, domain, by }, true);
}

async function addPlan(actor: Actor, name: string, premiumCents: number) {
  return withActor(actor, purpose, (dal) =>
    dal.plans.add({ name, tier: "SILVER", monthlyPremiumCents: premiumCents, coverAmountCents: 1_000_000, benefits: ["Hearse"] }),
  );
}

/** A family page for the case, open, with the deceased's name on it. */
async function familyPage(actor: Actor, caseId: string) {
  const draft = await withActor(actor, purpose, (dal) => dal.tributes.save(caseId, "Loved by Jane Furse."));
  await withActor(actor, purpose, (dal) => dal.tributes.approve(draft.id));
  return withActor(actor, purpose, (dal) => dal.tributes.publish(caseId));
}

/** Moves a listing back in time, as thirty days passing would. */
async function listedDaysAgo(tenantId: string, pageId: string, days: number): Promise<void> {
  const client = await adminPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await client.query(
      `UPDATE "TributePage" SET "siteListedAt" = (now() AT TIME ZONE 'UTC') - make_interval(days => $2) WHERE "id" = $1`,
      [pageId, days],
    );
    await client.query("COMMIT");
  } finally {
    client.release();
  }
}

before(async () => {
  await seedTwoTenants();
});
beforeEach(async () => {
  await clearFixtures();
  await seedTwoTenants();
  await setLetterhead(TENANT_A.id, "Parlour A Funerals");
  await setLetterhead(TENANT_B.id, "Parlour B Funerals");
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("writing the parlour's website", () => {
  it("is the owner's, and a staff member or a driver is refused", async () => {
    await withActor(ownerA, purpose, (dal) => dal.sitePage.save(PAGE));
    await assert.rejects(withActor(staffA, purpose, (dal) => dal.sitePage.save(PAGE)), AccessDeniedError);
    await assert.rejects(withActor(driverA, purpose, (dal) => dal.sitePage.get()), AccessDeniedError);
    const { page } = await withActor(staffA, purpose, (dal) => dal.sitePage.get());
    assert.deepEqual(page?.services, PAGE.services);
  });

  it("replaces what was saved rather than adding a second page", async () => {
    await withActor(ownerA, purpose, (dal) => dal.sitePage.save(PAGE));
    await withActor(ownerA, purpose, (dal) => dal.sitePage.save({ ...PAGE, services: ["Only this"] }));
    const { page } = await withActor(ownerA, purpose, (dal) => dal.sitePage.get());
    assert.deepEqual(page?.services, ["Only this"]);
    assert.equal(page?.updatedByUserId, USER_A.id);
  });

  it("refuses plans without the line saying who carries the cover, before the database does", async () => {
    await assert.rejects(
      withActor(ownerA, purpose, (dal) => dal.sitePage.save({ ...PAGE, showPlans: true })),
      /only with a line saying who carries the cover/,
    );
  });

  it("refuses words on the front page that sell", async () => {
    await assert.rejects(
      withActor(ownerA, purpose, (dal) => dal.sitePage.save({ ...PAGE, services: ["Special offer on caskets"] })),
      /reads as selling something/,
    );
  });

  it("refuses a colour that is not one of the palettes, in the data layer and in the database", async () => {
    await assert.rejects(
      withActor(ownerA, purpose, (dal) => dal.sitePage.save({ ...PAGE, theme: "#ff00ff" as never })),
      /colour from the list/,
    );
    const client = await adminPool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [TENANT_A.id]);
      await assert.rejects(
        client.query(`INSERT INTO "ParlourSitePage" ("id", "tenantId", "theme") VALUES (gen_random_uuid(), $1, 'pink')`, [
          TENANT_A.id,
        ]),
        /ParlourSitePage_theme_known/,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("is refused by the database too, for a script that skips the data layer", async () => {
    const client = await adminPool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [TENANT_A.id]);
      await assert.rejects(
        client.query(
          `INSERT INTO "ParlourSitePage" ("id", "tenantId", "showPlans") VALUES (gen_random_uuid(), $1, true)`,
          [TENANT_A.id],
        ),
        /ParlourSitePage_plans_need_disclosure/,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("says where the site is published, and nothing once it is withdrawn", async () => {
    assert.equal((await withActor(ownerA, purpose, (dal) => dal.sitePage.get())).domain, null);
    await publish(TENANT_A.id, "parlour-a.test");
    assert.equal((await withActor(ownerA, purpose, (dal) => dal.sitePage.get())).domain, "parlour-a.test");
    await recordParlourSite({ action: "withdraw", tenantId: TENANT_A.id }, true);
    assert.equal((await withActor(ownerA, purpose, (dal) => dal.sitePage.get())).domain, null);
  });
});

describe("the public website's lookup", () => {
  it("answers each parlour's domain with its own words and nobody else's", async () => {
    await withActor(ownerA, purpose, (dal) => dal.sitePage.save(PAGE));
    await withActor(ownerB, purpose, (dal) => dal.sitePage.save({ ...PAGE, services: ["Parlour B's service"] }));
    await publish(TENANT_A.id, "parlour-a.test");
    await publish(TENANT_B.id, "parlour-b.test");

    assert.deepEqual((await lookupParlourSitePage("www.parlour-a.test"))?.services, PAGE.services);
    assert.deepEqual((await lookupParlourSitePage("parlour-b.test"))?.services, ["Parlour B's service"]);
  });

  it("answers nothing before the site is published, after it is withdrawn, or for a host nobody recorded", async () => {
    await withActor(ownerA, purpose, (dal) => dal.sitePage.save(PAGE));
    assert.equal(await lookupParlourSitePage("parlour-a.test"), null);
    await publish(TENANT_A.id, "parlour-a.test");
    assert.equal(await lookupParlourSitePage("evil.parlour-a.test"), null);
    await recordParlourSite({ action: "withdraw", tenantId: TENANT_A.id }, true);
    assert.equal(await lookupParlourSitePage("parlour-a.test"), null);
  });

  it("returns the page's words and no id", async () => {
    await withActor(ownerA, purpose, (dal) => dal.sitePage.save(PAGE));
    await publish(TENANT_A.id, "parlour-a.test");
    const page = await lookupParlourSitePage("parlour-a.test");
    assert.deepEqual(Object.keys(page ?? {}).sort(), [
      "about",
      "answersDayAndNight",
      "hours",
      "languages",
      "notices",
      "plans",
      "plansDisclosure",
      "services",
      "theme",
    ]);
    assert.equal(page?.plans, null);
    assert.equal(page?.theme, "navy");
    assert.deepEqual(page?.notices, []);
  });

  it("lists no plans unless the owner chose to, even when plans are on offer", async () => {
    await addPlan(ownerA, "Silver family", 15_000);
    await withActor(ownerA, purpose, (dal) => dal.sitePage.save({ ...PAGE, plansDisclosure: DISCLOSURE }));
    await publish(TENANT_A.id, "parlour-a.test");
    const page = await lookupParlourSitePage("parlour-a.test");
    assert.equal(page?.plans, null);
    assert.equal(page?.plansDisclosure, null);
  });

  it("lists the plans on offer, with the disclosure, and only what a plan's card shows", async () => {
    await addPlan(ownerA, "Silver family", 15_000);
    const retired = await addPlan(ownerA, "Old plan", 9_000);
    await withActor(ownerA, purpose, (dal) => dal.plans.retire(retired.id));
    await addPlan(ownerB, "Parlour B plan", 20_000);
    await withActor(ownerA, purpose, (dal) =>
      dal.sitePage.save({ ...PAGE, showPlans: true, plansDisclosure: DISCLOSURE }),
    );
    await publish(TENANT_A.id, "parlour-a.test");

    const page = await lookupParlourSitePage("parlour-a.test");
    assert.equal(page?.plansDisclosure, DISCLOSURE);
    assert.deepEqual(page?.plans, [
      { name: "Silver family", tier: "SILVER", monthlyPremiumCents: 15_000, coverAmountCents: 1_000_000, benefits: ["Hearse"] },
    ]);
  });

  it("cannot be read directly by the application, only through the lookup", async () => {
    await withActor(ownerA, purpose, (dal) => dal.sitePage.save(PAGE));
    const pool = appPool();
    try {
      const { rowCount } = await pool.query(`SELECT 1 FROM "ParlourSitePage"`);
      assert.equal(rowCount, 0);
    } finally {
      await pool.end();
    }
  });
});

describe("funeral notices on the website", () => {
  const asked = "Lerato Mokoena";

  it("lists a family page because somebody in the family asked, and shows only the name and the link", async () => {
    const page = await familyPage(ownerA, CASE_A);
    await publish(TENANT_A.id, "parlour-a.test");
    assert.deepEqual((await lookupParlourSitePage("parlour-a.test"))?.notices, []);

    const listed = await withActor(staffA, purpose, (dal) => dal.tributes.listOnSite(CASE_A, `  ${asked} `));
    assert.equal(listed.siteAskedBy, asked);
    assert.equal(listed.siteListedByUserId, USER_A.id);

    const notices = (await lookupParlourSitePage("parlour-a.test"))?.notices ?? [];
    assert.equal(notices.length, 1);
    assert.deepEqual(Object.keys(notices[0]).sort(), ["listedAt", "name", "token"]);
    assert.equal(notices[0].name, "Nomsa Mokoena");
    assert.equal(notices[0].token, page.token);
    assert.ok(Math.abs(notices[0].listedAt.getTime() - (listed.siteListedAt?.getTime() ?? 0)) < 1000);
  });

  it("refuses a listing without who asked, or by a driver, or before there is a family page", async () => {
    await assert.rejects(
      withActor(ownerA, purpose, (dal) => dal.tributes.listOnSite(CASE_A, asked)),
      /Publish a page for the family/,
    );
    await familyPage(ownerA, CASE_A);
    await assert.rejects(withActor(ownerA, purpose, (dal) => dal.tributes.listOnSite(CASE_A, "  ")), /who in the family asked/);
    await assert.rejects(withActor(ownerA, purpose, (dal) => dal.tributes.listOnSite(CASE_A, "Lerato\nMokoena")), /one line/);
    await assert.rejects(withActor(driverA, purpose, (dal) => dal.tributes.listOnSite(CASE_A, asked)), AccessDeniedError);
  });

  it("is refused by the database without who asked and who listed it, for a script that skips the data layer", async () => {
    const page = await familyPage(ownerA, CASE_A);
    const client = await adminPool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [TENANT_A.id]);
      await assert.rejects(
        client.query(`UPDATE "TributePage" SET "siteListedAt" = now() WHERE "id" = $1`, [page.id]),
        /TributePage_site_listing_shaped/,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("takes a notice off at once and leaves the family page open", async () => {
    const page = await familyPage(ownerA, CASE_A);
    await publish(TENANT_A.id, "parlour-a.test");
    await withActor(ownerA, purpose, (dal) => dal.tributes.listOnSite(CASE_A, asked));
    const off = await withActor(staffA, purpose, (dal) => dal.tributes.takeOffSite(CASE_A));
    assert.ok(off.siteUnlistedAt);
    assert.equal(siteNoticeState(off).kind, "ended");
    assert.deepEqual((await lookupParlourSitePage("parlour-a.test"))?.notices, []);
    assert.equal((await lookupTributePage(page.token))?.revokedAt, null);
  });

  it("leaves the website by itself after thirty days, with nobody taking it off", async () => {
    const page = await familyPage(ownerA, CASE_A);
    await publish(TENANT_A.id, "parlour-a.test");
    await withActor(ownerA, purpose, (dal) => dal.tributes.listOnSite(CASE_A, asked));

    await listedDaysAgo(TENANT_A.id, page.id, 29);
    assert.equal((await lookupParlourSitePage("parlour-a.test"))?.notices.length, 1);
    assert.equal((await withActor(ownerA, purpose, (dal) => dal.sitePage.get())).notices.length, 1);

    await listedDaysAgo(TENANT_A.id, page.id, 31);
    assert.deepEqual((await lookupParlourSitePage("parlour-a.test"))?.notices, []);
    assert.deepEqual((await withActor(ownerA, purpose, (dal) => dal.sitePage.get())).notices, []);
    const row = await withActor(ownerA, purpose, (dal) => dal.tributes.current(CASE_A));
    assert.equal(row && siteNoticeState(row).kind, "ended");
  });

  it("never shows a family page that was withdrawn", async () => {
    const page = await familyPage(ownerA, CASE_A);
    await publish(TENANT_A.id, "parlour-a.test");
    await withActor(ownerA, purpose, (dal) => dal.tributes.listOnSite(CASE_A, asked));
    await withActor(ownerA, purpose, (dal) => dal.tributes.withdraw(page.id));
    assert.deepEqual((await lookupParlourSitePage("parlour-a.test"))?.notices, []);
  });

  it("shows notices on a site whose owner has written nothing yet", async () => {
    await familyPage(ownerA, CASE_A);
    await publish(TENANT_A.id, "parlour-a.test");
    await withActor(ownerA, purpose, (dal) => dal.tributes.listOnSite(CASE_A, asked));
    const page = await lookupParlourSitePage("parlour-a.test");
    assert.equal(page?.theme, "charcoal");
    assert.deepEqual(page?.services, []);
    assert.equal(page?.notices.length, 1);
  });

  it("keeps one parlour's notices off another parlour's site, and its case out of the other's reach", async () => {
    await familyPage(ownerA, CASE_A);
    await familyPage(ownerB, CASE_B);
    await publish(TENANT_A.id, "parlour-a.test");
    await publish(TENANT_B.id, "parlour-b.test");
    await withActor(ownerA, purpose, (dal) => dal.tributes.listOnSite(CASE_A, asked));

    assert.equal((await lookupParlourSitePage("parlour-a.test"))?.notices.length, 1);
    assert.deepEqual((await lookupParlourSitePage("parlour-b.test"))?.notices, []);
    await assert.rejects(withActor(ownerB, purpose, (dal) => dal.tributes.listOnSite(CASE_A, asked)), /Publish a page/);
    await assert.rejects(withActor(ownerB, purpose, (dal) => dal.tributes.takeOffSite(CASE_A)), /not on the website/);
    assert.equal((await lookupParlourSitePage("parlour-a.test"))?.notices.length, 1);
  });
});
