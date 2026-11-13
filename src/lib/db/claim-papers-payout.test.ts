/**
 * A claim's papers and its payout record (migration 20261024090000),
 * against the real database: who may, what it refuses, and what the
 * database keeps whatever the application asks.
 *
 *   npx tsx --test src/lib/db/claim-papers-payout.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { AccessDeniedError, CLAIM_PAPERS_DECIDED, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  MEMBER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";
import { parlourDayOf } from "@/lib/parlour-time";

const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const admin: Actor = { ...owner, role: "ADMIN" };
const staff: Actor = { ...owner, role: "STAFF" };
const context = { purpose: "test: a claim's papers and payout", route: "/book" };

let app: Pool;

before(async () => {
  app = appPool();
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
});

after(async () => {
  await clearFixtures();
  await app.end();
  await closeAdminPool();
  await disconnect();
});

async function openClaim(): Promise<string> {
  const claim = await withActor(owner, context, (dal) =>
    dal.members.openClaim(MEMBER_A, { slaDueAt: new Date(Date.now() + 7 * 86_400_000) }),
  );
  return claim.id;
}

async function decide(claimId: string, status: "APPROVED" | "DECLINED" = "APPROVED") {
  await withActor(owner, context, (dal) => dal.members.decideClaim(claimId, { status, basis: "Papers seen." }));
}

async function claimOf(claimId: string) {
  const file = await withActor(owner, context, (dal) => dal.members.file(MEMBER_A));
  const claim = file?.claims.find((c) => c.id === claimId);
  assert.ok(claim);
  return claim;
}

const today = () => parlourDayOf(new Date());
const payout = { amountCents: 1_500_000, paidTo: "Palesa Mokoena", providerReference: "PAY-0042" };

describe("a claim's papers", () => {
  it("ticks a paper in this person's name, once, and takes a mistaken tick off", async () => {
    const claimId = await openClaim();
    await withActor(staff, context, (dal) => dal.members.receiveClaimPaper(claimId, "DEATH_CERTIFICATE"));
    await withActor(staff, context, (dal) => dal.members.receiveClaimPaper(claimId, "DEATH_CERTIFICATE"));
    let claim = await claimOf(claimId);
    assert.equal(claim.papers.length, 1);
    assert.equal(claim.papers[0].kind, "DEATH_CERTIFICATE");
    assert.equal(claim.papers[0].receivedBy.name, USER_A.name);

    await withActor(staff, context, (dal) => dal.members.withdrawClaimPaper(claimId, "DEATH_CERTIFICATE"));
    claim = await claimOf(claimId);
    assert.equal(claim.papers.length, 0);

    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "action", "meta" FROM "AuditLog" WHERE "entity" = 'ClaimPaper' ORDER BY "at"`),
    );
    assert.deepEqual(
      rows.map((row) => row.action),
      ["CREATE", "DELETE"],
    );
  });

  it("keeps the papers as they were once a person has decided", async () => {
    const claimId = await openClaim();
    await withActor(owner, context, (dal) => dal.members.receiveClaimPaper(claimId, "DECEASED_ID"));
    await decide(claimId, "DECLINED");
    await assert.rejects(
      withActor(owner, context, (dal) => dal.members.receiveClaimPaper(claimId, "CLAIMANT_ID")),
      { message: CLAIM_PAPERS_DECIDED },
    );
    await assert.rejects(
      withActor(owner, context, (dal) => dal.members.withdrawClaimPaper(claimId, "DECEASED_ID")),
      { message: CLAIM_PAPERS_DECIDED },
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`DELETE FROM "ClaimPaper" WHERE "claimId" = $1`, [claimId])),
      /Its papers stay as they were/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "ClaimPaper" ("id", "tenantId", "claimId", "kind", "receivedByUserId")
           VALUES (gen_random_uuid(), $1, $2, 'CLAIMANT_ID', $3)`,
          [TENANT_A.id, claimId, USER_A.id],
        ),
      ),
      /Its papers stay as they were/,
    );
    assert.equal((await claimOf(claimId)).papers.length, 1);
  });

  it("stamps the database's time, and refuses a tick being edited", async () => {
    const claimId = await openClaim();
    await asTenant(app, TENANT_A.id, (q) =>
      q(
        `INSERT INTO "ClaimPaper" ("id", "tenantId", "claimId", "kind", "receivedByUserId", "receivedAt")
         VALUES (gen_random_uuid(), $1, $2, 'NOTICE_OF_DEATH', $3, '2020-01-01')`,
        [TENANT_A.id, claimId, USER_A.id],
      ),
    );
    const paper = (await claimOf(claimId)).papers[0];
    assert.ok(paper.receivedAt.getUTCFullYear() >= 2026, "the database's time, not 2020");
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(`UPDATE "ClaimPaper" SET "kind" = 'DECEASED_ID' WHERE "claimId" = $1`, [claimId]),
      ),
      /permission denied/,
    );
  });

  it("refuses a paper in one parlour that names another parlour's claim", async () => {
    const claimId = await openClaim();
    await assert.rejects(
      asTenant(app, TENANT_B.id, (q) =>
        q(
          `INSERT INTO "ClaimPaper" ("id", "tenantId", "claimId", "kind", "receivedByUserId")
           VALUES (gen_random_uuid(), $1, $2, 'DEATH_CERTIFICATE', $3)`,
          [TENANT_B.id, claimId, USER_A.id],
        ),
      ),
    );
  });
});

describe("a claim's payout record", () => {
  it("records a payout on an approved claim, once, in the person's name", async () => {
    const claimId = await openClaim();
    await decide(claimId);
    await withActor(admin, context, (dal) =>
      dal.members.recordClaimPayout(claimId, { ...payout, paidOn: today() }),
    );
    const recorded = (await claimOf(claimId)).payout;
    assert.ok(recorded);
    assert.equal(recorded.amountCents, 1_500_000);
    assert.equal(recorded.paidTo, "Palesa Mokoena");
    assert.equal(recorded.providerReference, "PAY-0042");
    assert.equal(recorded.recordedBy.name, USER_A.name);

    await assert.rejects(
      withActor(owner, context, (dal) => dal.members.recordClaimPayout(claimId, { ...payout, paidOn: today() })),
      /already recorded/,
    );
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'ClaimPayout'`),
    );
    assert.equal(rows.length, 1);
    assert.equal(JSON.stringify(rows[0].meta).includes("Palesa"), false, "the audit keeps the amount, not the name");
  });

  it("refuses staff, an open or declined claim, and a day still to come", async () => {
    const claimId = await openClaim();
    await assert.rejects(
      withActor(owner, context, (dal) => dal.members.recordClaimPayout(claimId, { ...payout, paidOn: today() })),
      /only on a claim a person approved/,
    );
    await decide(claimId);
    await assert.rejects(
      withActor(staff, context, (dal) => dal.members.recordClaimPayout(claimId, { ...payout, paidOn: today() })),
      AccessDeniedError,
    );
    await assert.rejects(
      withActor(owner, context, (dal) => dal.members.recordClaimPayout(claimId, { ...payout, paidOn: "2999-01-01" })),
      /once the provider has paid/,
    );
    await assert.rejects(
      withActor(owner, context, (dal) =>
        dal.members.recordClaimPayout(claimId, { ...payout, providerReference: "  ", paidOn: today() }),
      ),
      /provider's reference/,
    );

    const declined = await openClaim();
    await decide(declined, "DECLINED");
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "ClaimPayout" ("id", "tenantId", "claimId", "amountCents", "paidTo", "paidOn", "providerReference", "recordedByUserId")
           VALUES (gen_random_uuid(), $1, $2, 100, 'Somebody', CURRENT_DATE, 'X', $3)`,
          [TENANT_A.id, declined, USER_A.id],
        ),
      ),
      /only on a claim a person approved/,
    );
  });

  it("keeps a payout as it was recorded", async () => {
    const claimId = await openClaim();
    await decide(claimId);
    await withActor(owner, context, (dal) => dal.members.recordClaimPayout(claimId, { ...payout, paidOn: today() }));
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`UPDATE "ClaimPayout" SET "amountCents" = 1 WHERE "claimId" = $1`, [claimId])),
      /permission denied/,
    );
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) => q(`DELETE FROM "ClaimPayout" WHERE "claimId" = $1`, [claimId])),
      /permission denied/,
    );
  });
});
