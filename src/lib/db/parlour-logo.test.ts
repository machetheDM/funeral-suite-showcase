/**
 * A parlour's logo is its own: shown in its own office and on its own
 * website, and the database keeps nothing but a small PNG.
 *
 *   npx tsx --test src/lib/db/parlour-logo.test.ts
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import sharp from "sharp";
import { lookupParlourLogo } from "@/lib/auth/lookups";
import { logoSha256, normaliseLogo, type ParlourLogo } from "@/lib/parlour-logo";
import { recordParlourSite } from "@/lib/parlour-site-record";
import { disconnect } from "./client";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import {
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  DRIVER_A,
  seedTrialFixture,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  TENANT_T,
  USER_A,
  USER_T,
} from "./test-support";

const by = "Operator In Test";
let pool: Pool;

async function logoOf(r: number, g: number, b: number): Promise<ParlourLogo> {
  const result = await normaliseLogo(
    await sharp({ create: { width: 120, height: 120, channels: 3, background: { r, g, b } } }).png().toBuffer(),
  );
  if ("error" in result) throw new Error(result.error);
  return result.logo;
}

async function saveLogo(tenantId: string, logo: ParlourLogo): Promise<void> {
  await asOperator(tenantId, (q) =>
    q(
      `INSERT INTO "TenantLogo" ("id", "tenantId", "contentType", "data", "sha256") VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
      [tenantId, logo.contentType, logo.data, logo.sha256],
    ),
  );
}

async function setLetterhead(tenantId: string): Promise<void> {
  await asOperator(tenantId, (q) =>
    q(
      `INSERT INTO "TenantBranding" ("id", "tenantId", "legalName", "address", "phone")
       VALUES (gen_random_uuid(), $1, 'A Parlour', '12 Church Street, Marble Hall', '013 261 0000')
       ON CONFLICT ("tenantId") DO NOTHING`,
      [tenantId],
    ),
  );
}

before(() => {
  pool = appPool();
});
beforeEach(async () => {
  await clearFixtures();
  await seedTwoTenants();
});
after(async () => {
  await clearFixtures();
  await pool.end();
  await closeAdminPool();
  await disconnect();
});

describe("a parlour's logo", () => {
  it("is on that parlour's website, at its domain and at www, and nobody else's", async () => {
    const a = await logoOf(91, 34, 48);
    const b = await logoOf(28, 47, 74);
    for (const [tenant, logo, domain] of [
      [TENANT_A.id, a, "parlour-a.test"],
      [TENANT_B.id, b, "parlour-b.test"],
    ] as const) {
      await setLetterhead(tenant);
      await saveLogo(tenant, logo);
      await recordParlourSite({ action: "publish", tenantId: tenant, domain, by }, true);
    }
    assert.equal((await lookupParlourLogo("parlour-a.test"))?.sha256, a.sha256);
    assert.equal((await lookupParlourLogo("www.parlour-a.test"))?.sha256, a.sha256);
    assert.equal((await lookupParlourLogo("www.parlour-b.test"))?.sha256, b.sha256);
    assert.deepEqual(Buffer.from((await lookupParlourLogo("parlour-a.test"))!.data), a.data);
    assert.equal(await lookupParlourLogo("evil.parlour-a.test"), null);
    assert.equal(await lookupParlourLogo(""), null);
  });

  it("leaves the website when the site is withdrawn, and was never there without one", async () => {
    await setLetterhead(TENANT_A.id);
    await saveLogo(TENANT_A.id, await logoOf(91, 34, 48));
    assert.equal(await lookupParlourLogo("parlour-a.test"), null);
    await recordParlourSite({ action: "publish", tenantId: TENANT_A.id, domain: "parlour-a.test", by }, true);
    assert.ok(await lookupParlourLogo("parlour-a.test"));
    await recordParlourSite({ action: "withdraw", tenantId: TENANT_A.id }, true);
    assert.equal(await lookupParlourLogo("parlour-a.test"), null);
  });

  it("is read by the application inside its own parlour only", async () => {
    await saveLogo(TENANT_A.id, await logoOf(91, 34, 48));
    const seen = async (tenantId: string | null) =>
      asTenant(pool, tenantId, async (q) => (await q(`SELECT 1 FROM "TenantLogo"`)).rowCount);
    assert.equal(await seen(TENANT_A.id), 1);
    assert.equal(await seen(TENANT_B.id), 0);
    assert.equal(await seen(null), 0);
  });

  it("is kept by the database only as a small PNG beside the hash of its own bytes", async () => {
    const good = await logoOf(91, 34, 48);
    const refuse = (data: Buffer, sha256: string, contentType = "image/png") =>
      assert.rejects(
        asOperator(TENANT_A.id, (q) =>
          q(
            `INSERT INTO "TenantLogo" ("id", "tenantId", "contentType", "data", "sha256") VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
            [TENANT_A.id, contentType, data, sha256],
          ),
        ),
        /check constraint/,
      );
    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>");
    await refuse(svg, logoSha256(svg), "image/svg+xml");
    await refuse(svg, logoSha256(svg));
    await refuse(good.data, "0".repeat(64));
    const huge = Buffer.concat([good.data, Buffer.alloc(300 * 1024)]);
    await refuse(huge, logoSha256(huge));
  });
});

describe("the owner changing the logo in the office", () => {
  const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
  const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
  const ownerT: Actor = { userId: USER_T.id, tenantId: TENANT_T.id, email: USER_T.email, role: "OWNER" };
  const office = { purpose: "test: change the parlour's logo", route: "/branding" };

  const current = (actor: Actor) => withActor(actor, office, (dal) => dal.logo.current());
  const trail = (tenantId: string) =>
    asOperator(tenantId, (q) =>
      q(`SELECT action, meta FROM "AuditLog" WHERE entity = 'TenantLogo' ORDER BY at ASC`),
    ).then((r) => r.rows.map((row) => ({ action: row.action, meta: row.meta })));

  it("saves the owner's picture for that parlour only, and replaces it in place", async () => {
    const first = await logoOf(91, 34, 48);
    const second = await logoOf(28, 47, 74);
    await withActor(ownerA, office, (dal) => dal.logo.set(first));
    assert.equal((await current(ownerA))?.sha256, first.sha256);
    await withActor(ownerA, office, (dal) => dal.logo.set(second));
    assert.equal((await current(ownerA))?.sha256, second.sha256);
    const rows = await asOperator(TENANT_A.id, (q) => q(`SELECT sha256 FROM "TenantLogo"`));
    assert.deepEqual(rows.rows, [{ sha256: second.sha256 }]);
    // Parlour B still has none: row-level security held the write to A.
    assert.equal((await asOperator(TENANT_B.id, (q) => q(`SELECT 1 FROM "TenantLogo"`))).rowCount, 0);
    // Recorded by its hash and size, never the picture.
    assert.deepEqual(await trail(TENANT_A.id), [
      { action: "CREATE", meta: { sha256: first.sha256, bytes: first.data.length } },
      { action: "UPDATE", meta: { sha256: second.sha256, bytes: second.data.length } },
    ]);
  });

  it("takes the logo away, and says when there was none", async () => {
    const logo = await logoOf(91, 34, 48);
    await withActor(ownerA, office, (dal) => dal.logo.set(logo));
    assert.equal(await withActor(ownerA, office, (dal) => dal.logo.remove()), true);
    assert.equal(await current(ownerA), null);
    assert.equal(await withActor(ownerA, office, (dal) => dal.logo.remove()), false);
  });

  it("refuses anybody but the owner, and writes nothing", async () => {
    const logo = await logoOf(91, 34, 48);
    await assert.rejects(
      withActor(driverA, office, (dal) => dal.logo.set(logo)),
      (error: unknown) => error instanceof AccessDeniedError,
    );
    assert.equal((await asOperator(TENANT_A.id, (q) => q(`SELECT 1 FROM "TenantLogo"`))).rowCount, 0);
  });

  it("lets a trial parlour show the prospect's own logo", async () => {
    await seedTrialFixture();
    const logo = await logoOf(28, 47, 74);
    await withActor(ownerT, office, (dal) => dal.logo.set(logo));
    assert.equal((await current(ownerT))?.sha256, logo.sha256);
  });
});
