/**
 * Phase 2 opening: premiums are events, a driver cannot open the book,
 * and one parlour cannot read another's member.
 *
 *   npx tsx --test src/lib/db/book.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, ClaimDecidedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { memberStanding } from "@/lib/book-position";
import { parlourDayOf } from "@/lib/parlour-time";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  DRIVER_A,
  MEMBER_A,
  asOperator,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
} from "./test-support";

const ownerA: Actor = {
  userId: USER_A.id,
  tenantId: TENANT_A.id,
  email: USER_A.email,
  role: "OWNER",
};

const ownerB: Actor = {
  userId: USER_B.id,
  tenantId: TENANT_B.id,
  email: USER_B.email,
  role: "OWNER",
};

const driverA: Actor = {
  userId: DRIVER_A.id,
  tenantId: TENANT_A.id,
  email: DRIVER_A.email,
  role: "DRIVER",
};

const purpose = { purpose: "record this month's premium", route: "/book" };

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

describe("the book", () => {
  it("derives paid up from a premium event and refuses a larger refund", async () => {
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({
        membershipNo: "A-BOOK-1",
        fullName: "Kabelo Sithole",
        monthlyPremiumCents: 15000,
      }),
    );
    const period = parlourDayOf(new Date()).slice(0, 7);

    await withActor(ownerA, purpose, (dal) =>
      dal.members.recordPremium(member.id, {
        kind: "RECEIVED",
        amountCents: 15000,
        period,
        method: "CASH",
      }),
    );

    const file = await withActor(ownerA, purpose, (dal) => dal.members.file(member.id));
    assert.ok(file);
    assert.equal(
      memberStanding({
        monthlyPremiumCents: file.monthlyPremiumCents,
        events: file.premiums,
        currentPeriod: period,
        joinedPeriod: parlourDayOf(file.createdAt).slice(0, 7),
      }),
      "PAID_UP",
    );

    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.members.recordPremium(member.id, {
            kind: "REFUNDED",
            amountCents: 20000,
            period,
            method: "CASH",
          }),
        ),
      /cannot exceed/,
    );
  });

  it("adds a dependant without inventing a title", async () => {
    const row = await withActor(ownerA, purpose, (dal) =>
      dal.members.addDependant(MEMBER_A, {
        fullName: "Nthabiseng Sithole",
        relation: "CHILD",
      }),
    );
    assert.equal(row.fullName, "Nthabiseng Sithole");
    assert.equal(row.relation, "CHILD");
  });

  it("refuses a driver who opens the book", async () => {
    await assert.rejects(
      () => withActor(driverA, { purpose: "curiosity", route: "/book" }, (dal) => dal.members.list()),
      AccessDeniedError,
    );
  });

  it("does not show parlour A's new member to parlour B", async () => {
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({
        membershipNo: "A-BOOK-2",
        fullName: "Lerato Dlamini",
        monthlyPremiumCents: 10000,
      }),
    );
    const seen = await withActor(ownerB, purpose, (dal) => dal.members.file(member.id));
    assert.equal(seen, null);
    assert.equal(member.tenantId, TENANT_A.id);
    assert.notEqual(TENANT_A.id, TENANT_B.id);
  });

  it("freezes a certificate and does not add a later dependant to that paper", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.tenantBranding.upsert({
        legalName: "Parlour A Memorial",
        address: "1 Main Road",
        phone: "+27130000001",
      }),
    );
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({
        membershipNo: "A-CERT-1",
        fullName: "Kabelo Sithole",
        monthlyPremiumCents: 15000,
      }),
    );
    const certificate = await withActor(ownerA, purpose, (dal) =>
      dal.members.issueCertificate(member.id),
    );
    await withActor(ownerA, purpose, (dal) =>
      dal.members.addDependant(member.id, { fullName: "Later Child", relation: "CHILD" }),
    );
    const snapshot = certificate.snapshot as { dependants: unknown[] };
    assert.equal(snapshot.dependants.length, 0);
    assert.equal(typeof certificate.token, "string");
  });

  it("stores who decided a claim and refuses a second decision", async () => {
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({
        membershipNo: "A-CLAIM-1",
        fullName: "Lerato Dlamini",
        monthlyPremiumCents: 10000,
      }),
    );
    const claim = await withActor(ownerA, purpose, (dal) =>
      dal.members.openClaim(member.id, { slaDueAt: new Date("2026-10-01T10:00:00.000Z") }),
    );
    assert.equal(claim.status, "OPEN");
    assert.equal(claim.decidedByUserId, null);

    const decided = await withActor(ownerA, purpose, (dal) =>
      dal.members.decideClaim(claim.id, { status: "APPROVED", basis: "Waiting period has passed." }),
    );
    assert.equal(decided.status, "APPROVED");
    assert.equal(decided.decidedByUserId, USER_A.id);
    assert.match(decided.basis ?? "", /Waiting period/);

    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.members.decideClaim(claim.id, { status: "DECLINED", basis: "Changed our minds." }),
        ),
      // Its own class, so the member's page is drawn again with the
      // decision that stands rather than left showing the claim Open.
      (error) => error instanceof ClaimDecidedError && /not overwritten/.test(error.message),
    );
  });

  it("freezes a statement so a later receipt does not change that paper", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.tenantBranding.upsert({
        legalName: "Parlour A Memorial",
        address: "1 Main Road",
        phone: "+27130000001",
      }),
    );
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({
        membershipNo: "A-STMT-1",
        fullName: "Kabelo Sithole",
        monthlyPremiumCents: 15000,
      }),
    );
    const statement = await withActor(ownerA, purpose, (dal) =>
      dal.members.issueStatement(member.id, "2026-09"),
    );
    await withActor(ownerA, purpose, (dal) =>
      dal.members.recordPremium(member.id, {
        kind: "RECEIVED",
        amountCents: 15000,
        period: "2026-09",
        method: "EFT",
      }),
    );
    const snapshot = statement.snapshot as { events: unknown[] };
    assert.equal(snapshot.events.length, 0);
  });

  it("freezes Due, not Lapsed, on the statement of a member who paid the month before and not yet this one", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.tenantBranding.upsert({
        legalName: "Parlour A Memorial",
        address: "1 Main Road",
        phone: "+27130000001",
      }),
    );
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({
        membershipNo: "A-STMT-2",
        fullName: "Lesedi Mampuru",
        monthlyPremiumCents: 15000,
      }),
    );
    // On the book since January, so August and September are both owed.
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Member" SET "createdAt" = '2026-01-15T08:00:00Z' WHERE "id" = $1`, [member.id]),
    );
    for (const [period, amountCents] of [["2026-08", 15000], ["2026-09", 5000]] as const) {
      await withActor(ownerA, purpose, (dal) =>
        dal.members.recordPremium(member.id, { kind: "RECEIVED", amountCents, period, method: "CASH" }),
      );
    }

    const statement = await withActor(ownerA, purpose, (dal) =>
      dal.members.issueStatement(member.id, "2026-09"),
    );
    const snapshot = statement.snapshot as { standing: string; events: { amountCents: number }[] };
    // With only September's receipts loaded, the statement used to see August
    // as empty and freeze Lapsed onto the paper.
    assert.equal(snapshot.standing, "DUE");
    // August is read for the standing and never printed on September's paper.
    assert.deepEqual(
      snapshot.events.map((event) => event.amountCents),
      [5000],
    );
  });
});
