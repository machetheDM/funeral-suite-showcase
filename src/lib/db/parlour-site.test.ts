/**
 * A parlour's own website shows its letterhead, and only its letterhead,
 * to whoever types its address.
 *
 *   npx tsx --test src/lib/db/parlour-site.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { disconnect } from "./client";
import { lookupParlourSite } from "@/lib/auth/lookups";
import { recordParlourSite } from "@/lib/parlour-site-record";
import { adminPool, appPool, TENANT_A, TENANT_B, seedTwoTenants, clearFixtures, closeAdminPool } from "./test-support";

const by = "Operator In Test";

async function setLetterhead(tenantId: string, legalName: string): Promise<void> {
  const client = await adminPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await client.query(
      `INSERT INTO "TenantBranding" ("id", "tenantId", "legalName", "address", "phone", "email", "tagline")
       VALUES (gen_random_uuid(), $1, $2, '12 Church Street, Marble Hall', '013 261 0000', 'enquiry@example.invalid', 'With you, day and night')
       ON CONFLICT ("tenantId") DO UPDATE SET "legalName" = EXCLUDED."legalName"`,
      [tenantId, legalName],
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
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("a parlour's own website", () => {
  it("shows that parlour's letterhead at its domain and at www, and nobody else's", async () => {
    await setLetterhead(TENANT_A.id, "Parlour A Funerals");
    await setLetterhead(TENANT_B.id, "Parlour B Funerals");
    await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a.test", by }, true);
    await recordParlourSite({ action: "publish", tenantId: TENANT_B.id, domain: "parlour-b.test", by }, true);

    assert.equal((await lookupParlourSite("parlour-a.test"))?.legalName, "Parlour A Funerals");
    assert.equal((await lookupParlourSite("www.parlour-a.test"))?.legalName, "Parlour A Funerals");
    assert.equal((await lookupParlourSite("www.parlour-b.test"))?.legalName, "Parlour B Funerals");
  });

  it("returns the six letterhead fields and nothing that names the parlour's records", async () => {
    await setLetterhead(TENANT_A.id, "Parlour A Funerals");
    await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a.test", by }, true);
    const site = await lookupParlourSite("www.parlour-a.test");
    assert.deepEqual(Object.keys(site ?? {}).sort(), ["address", "email", "legalName", "phone", "registrationNo", "tagline"]);
  });

  it("answers nothing for a host nobody recorded, or one that only ends like a recorded domain", async () => {
    await setLetterhead(TENANT_A.id, "Parlour A Funerals");
    await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a.test", by }, true);
    assert.equal(await lookupParlourSite("nobody.test"), null);
    assert.equal(await lookupParlourSite("evil.parlour-a.test"), null);
    assert.equal(await lookupParlourSite(""), null);
  });

  it("stops answering the moment it is withdrawn", async () => {
    await setLetterhead(TENANT_A.id, "Parlour A Funerals");
    await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a.test", by }, true);
    await recordParlourSite({ action: "withdraw", tenantId: TENANT_A.id }, true);
    assert.equal(await lookupParlourSite("www.parlour-a.test"), null);
  });

  it("cannot be read directly by the application, only through the lookup", async () => {
    await setLetterhead(TENANT_A.id, "Parlour A Funerals");
    await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a.test", by }, true);
    const pool = appPool();
    try {
      const { rowCount } = await pool.query(`SELECT 1 FROM "ParlourSite"`);
      assert.equal(rowCount, 0);
    } finally {
      await pool.end();
    }
  });
});

describe("recording a parlour's website", () => {
  it("writes nothing on a dry run", async () => {
    await setLetterhead(TENANT_A.id, "Parlour A Funerals");
    const outcome = await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a.test", by }, false);
    assert.equal(outcome.wrote, false);
    assert.deepEqual(outcome.refusals, []);
    assert.equal(await lookupParlourSite("parlour-a.test"), null);
  });

  it("refuses a parlour with no letterhead, because the page would have nothing to show", async () => {
    const outcome = await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a.test", by }, true);
    assert.equal(outcome.wrote, false);
    assert.match(outcome.refusals.join(" "), /no letterhead/);
  });

  it("refuses a domain that is already another parlour's", async () => {
    await setLetterhead(TENANT_A.id, "Parlour A Funerals");
    await setLetterhead(TENANT_B.id, "Parlour B Funerals");
    await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a.test", by }, true);
    await assert.rejects(
      recordParlourSite({ action: "publish", tenantId: TENANT_B.id, domain: "parlour-a.test", by }, true),
      /already another parlour's site/,
    );
    assert.equal((await lookupParlourSite("parlour-a.test"))?.legalName, "Parlour A Funerals");
  });

  it("moves a parlour to a new domain, and the old one stops answering", async () => {
    await setLetterhead(TENANT_A.id, "Parlour A Funerals");
    await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a.test", by }, true);
    const outcome = await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a2.test", by }, true);
    assert.match(outcome.summary, /in place of parlour-a\.test/);
    assert.equal(await lookupParlourSite("parlour-a.test"), null);
    assert.equal((await lookupParlourSite("parlour-a2.test"))?.legalName, "Parlour A Funerals");
  });

  it("refuses a tenant id this database does not hold", async () => {
    const outcome = await recordParlourSite(
      { action: "publish", tenantId: "99999999-9999-4999-8999-999999999999", domain: "nobody.test", by },
      true,
    );
    assert.match(outcome.refusals.join(" "), /No parlour has that tenant id/);
  });
});
