/**
 * Phase 1 Document pack / quotation branding slice: issue pack documents on
 * a case, freeze a quotation snapshot with letterhead, and refuse a driver.
 *
 *   npx tsx --test src/lib/db/document-pack.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, LetterheadRequiredError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { isPackSnapshot } from "@/lib/pack-snapshot";
import { isQuotationSnapshot } from "@/lib/quotation-snapshot";
import {
  TENANT_A,
  USER_A,
  DRIVER_A,
  CASE_A,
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

const driverA: Actor = {
  userId: DRIVER_A.id,
  tenantId: TENANT_A.id,
  email: DRIVER_A.email,
  role: "DRIVER",
};

const purpose = {
  purpose: "issue quotation for family",
  route: "/cases",
};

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

describe("document pack and quotation branding", () => {
  it("saves letterhead so a quotation can print with the parlour name", async () => {
    const branding = await withActor(ownerA, purpose, (dal) =>
      dal.tenantBranding.upsert({
        legalName: "Parlour A Memorial",
        address: "1 Main Road, Marble Hall",
        phone: "+27130000001",
        email: "desk@parlour-a.invalid",
        registrationNo: "CIPC-DEMO-A",
        tagline: "Dignity, as recorded",
      }),
    );

    assert.equal(branding.legalName, "Parlour A Memorial");
    assert.equal(branding.phone, "+27130000001");

    const loaded = await withActor(
      ownerA,
      { purpose: "read letterhead before print", route: "/branding" },
      (dal) => dal.tenantBranding.get(),
    );
    assert.equal(loaded?.legalName, "Parlour A Memorial");
  });

  it("issues a quotation that freezes lines and letterhead into a snapshot", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.tenantBranding.upsert({
        legalName: "Parlour A Memorial",
        address: "1 Main Road, Marble Hall",
        phone: "+27130000001",
      }),
    );
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.addLine(CASE_A, {
        kind: "COFFIN",
        description: "Standard oak coffin",
        quantity: 1,
        unitPriceCents: 850000,
      }),
    );
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.addLine(CASE_A, {
        kind: "CATERING",
        description: "Family catering",
        quantity: 2,
        unitPriceCents: 6500,
      }),
    );

    const quote = await withActor(ownerA, purpose, (dal) =>
      dal.cases.issueDocument(CASE_A, { kind: "QUOTE" }),
    );

    assert.equal(quote.kind, "QUOTE");
    assert.equal(quote.title, "Quotation");
    assert.equal(quote.issuedByUserId, USER_A.id);
    assert.ok(isQuotationSnapshot(quote.snapshot));
    assert.equal(quote.snapshot.branding.legalName, "Parlour A Memorial");
    assert.equal(quote.snapshot.lines.length, 2);
    assert.equal(quote.snapshot.totalCents, 850000 + 13000);

    // A later line edit must not rewrite the paper the family was shown.
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.addLine(CASE_A, {
        kind: "TENT",
        description: "Added after quote",
        quantity: 1,
        unitPriceCents: 250000,
      }),
    );
    const reprinted = await withActor(
      ownerA,
      { purpose: "reprint quotation", route: `/cases/${CASE_A}/documents/${quote.id}` },
      (dal) => dal.documents.byId(quote.id),
    );
    assert.ok(isQuotationSnapshot(reprinted?.snapshot));
    assert.equal(reprinted?.snapshot.totalCents, 850000 + 13000);
    assert.equal(reprinted?.snapshot.lines.length, 2);
  });

  it("refuses a quotation without branding or without case lines", async () => {
    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.issueDocument(CASE_A, { kind: "QUOTE" }),
      ),
      (e: unknown) =>
        e instanceof Error && /at least one case line/.test(e.message),
    );

    await withActor(ownerA, purpose, (dal) =>
      dal.cases.addLine(CASE_A, {
        kind: "COFFIN",
        description: "Standard oak coffin",
        quantity: 1,
        unitPriceCents: 850000,
      }),
    );

    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.issueDocument(CASE_A, { kind: "QUOTE" }),
      ),
      (e: unknown) => e instanceof LetterheadRequiredError,
    );
  });

  it("refuses a quotation before the letterhead exists with an error that names it, and creates no document", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.addLine(CASE_A, {
        kind: "COFFIN",
        description: "Standard oak coffin",
        quantity: 1,
        unitPriceCents: 850000,
      }),
    );

    await assert.rejects(
      withActor(ownerA, purpose, (dal) =>
        dal.cases.issueDocument(CASE_A, { kind: "QUOTE" }),
      ),
      (e: unknown) =>
        e instanceof LetterheadRequiredError && /letterhead/i.test(e.message),
    );

    const documents = await withActor(ownerA, purpose, (dal) =>
      dal.documents.listForCase(CASE_A),
    );
    assert.equal(documents.length, 0);
  });

  it("issues a non-quote pack document without requiring branding", async () => {
    const intake = await withActor(ownerA, purpose, (dal) =>
      dal.cases.issueDocument(CASE_A, { kind: "INTAKE" }),
    );
    assert.equal(intake.kind, "INTAKE");
    assert.equal(intake.title, "Intake form");
    assert.ok(isPackSnapshot(intake.snapshot));
    assert.equal(intake.snapshot.paper, "INTAKE");
    assert.equal(intake.snapshot.branding, null);

    const listed = await withActor(ownerA, purpose, (dal) =>
      dal.documents.listForCase(CASE_A),
    );
    assert.equal(listed.length, 1);
    assert.equal(listed[0].kind, "INTAKE");
  });

  it("puts the date of death on the intake, burial order and programme, and not on the money papers", async () => {
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Deceased" SET "dateOfDeath" = '2026-10-27' WHERE "caseId" = $1`, [CASE_A]),
    );
    for (const kind of ["INTAKE", "BURIAL_ORDER", "PROGRAMME", "CONTRACT"] as const) {
      const paper = await withActor(ownerA, purpose, (dal) => dal.cases.issueDocument(CASE_A, { kind }));
      assert.ok(isPackSnapshot(paper.snapshot));
      if (kind === "CONTRACT") assert.equal("dateOfDeath" in paper.snapshot, false);
      else assert.equal(paper.snapshot.dateOfDeath, "2026-10-27", kind);
    }
  });

  it("refuses a driver who tries to read branding or issue a document", async () => {
    await assert.rejects(
      withActor(driverA, { purpose: "curiosity", route: "/branding" }, (dal) =>
        dal.tenantBranding.get(),
      ),
      (e: unknown) => e instanceof AccessDeniedError,
    );

    await assert.rejects(
      withActor(driverA, { purpose: "curiosity", route: "/cases" }, (dal) =>
        dal.cases.issueDocument(CASE_A, { kind: "INTAKE" }),
      ),
      (e: unknown) => e instanceof AccessDeniedError,
    );
  });
});
