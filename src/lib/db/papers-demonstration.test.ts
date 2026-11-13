/**
 * Papers from a parlour that is not live say they are demonstrations. The
 * data layer sets the mark at issue, in the paper's own transaction, and
 * never sets it for a live parlour. Without it, a certificate issued in the
 * hosted showcase or a prospect's trial would be vouched for by the public
 * check behind its QR, under whatever letterhead was typed in.
 *
 * The letterhead in these fixtures does not end in (DEMO), on purpose: the
 * showcase's letterhead can be edited by whoever signs in, so the mark is
 * what has to hold.
 *
 *   npx tsx --test src/lib/db/papers-demonstration.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { lookupCertificateForVerify } from "@/lib/auth/lookups";
import { isCertificateSnapshot, isDemonstrationPaper, isStatementSnapshot } from "@/lib/book-papers";
import { isPackSnapshot } from "@/lib/pack-snapshot";
import { isQuotationSnapshot } from "@/lib/quotation-snapshot";
import {
  CASE_A,
  MEMBER_A,
  TENANT_A,
  USER_A,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const purpose = { purpose: "issue a paper", route: "/book" };

async function letterhead(): Promise<void> {
  await withActor(ownerA, purpose, (dal) =>
    dal.tenantBranding.upsert({
      legalName: "Parlour A Memorial",
      address: "1 Main Road, Marble Hall",
      phone: "+27130000001",
    }),
  );
}

/** Runs `fn` with tenant A as a demonstration parlour, and puts it back. */
async function asDemonstration<T>(fn: () => Promise<T>): Promise<T> {
  await setTenantKind(TENANT_A.id, "DEMO");
  try {
    return await fn();
  } finally {
    await setTenantKind(TENANT_A.id, "LIVE");
  }
}

before(async () => {
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
  await letterhead();
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("papers from a parlour that is not live", () => {
  it("a certificate issued in a parlour that is not live says it is a demonstration", async () => {
    const certificate = await asDemonstration(() =>
      withActor(ownerA, purpose, (dal) => dal.members.issueCertificate(MEMBER_A)),
    );
    assert.ok(isCertificateSnapshot(certificate.snapshot));
    assert.equal(certificate.snapshot.demonstration, true);
    assert.equal(isDemonstrationPaper(certificate.snapshot), true);

    // The public check reads the frozen paper, so it still says so after the
    // parlour's kind has changed back.
    const checked = await lookupCertificateForVerify(certificate.token);
    assert.ok(checked && isCertificateSnapshot(checked.snapshot));
    assert.equal(isDemonstrationPaper(checked.snapshot), true);
  });

  it("a certificate issued in a live parlour carries no demonstration mark", async () => {
    const certificate = await withActor(ownerA, purpose, (dal) => dal.members.issueCertificate(MEMBER_A));
    assert.ok(isCertificateSnapshot(certificate.snapshot));
    // Not false: absent. A live paper's JSON is what it was before the mark.
    assert.equal(Object.hasOwn(certificate.snapshot, "demonstration"), false);
    assert.equal(isDemonstrationPaper(certificate.snapshot), false);

    const checked = await lookupCertificateForVerify(certificate.token);
    assert.ok(checked && isCertificateSnapshot(checked.snapshot));
    assert.equal(isDemonstrationPaper(checked.snapshot), false);
  });

  it("a statement and a quotation issued in a parlour that is not live say they are demonstrations", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.cases.addLine(CASE_A, { kind: "COFFIN", description: "Standard oak coffin", quantity: 1, unitPriceCents: 850000 }),
    );
    const { statement, quote } = await asDemonstration(async () => ({
      statement: await withActor(ownerA, purpose, (dal) => dal.members.issueStatement(MEMBER_A, "2026-09")),
      quote: await withActor(ownerA, purpose, (dal) => dal.cases.issueDocument(CASE_A, { kind: "QUOTE" })),
    }));
    assert.ok(isStatementSnapshot(statement.snapshot));
    assert.equal(statement.snapshot.demonstration, true);
    assert.equal(isDemonstrationPaper(statement.snapshot), true);
    assert.ok(isQuotationSnapshot(quote.snapshot));
    assert.equal(quote.snapshot.demonstration, true);
    // The quotation page reads the letterhead from the snapshot's branding.
    assert.equal(
      isDemonstrationPaper({ demonstration: quote.snapshot.demonstration, legalName: quote.snapshot.branding.legalName }),
      true,
    );

    // The same papers from a live parlour carry no mark.
    const liveStatement = await withActor(ownerA, purpose, (dal) => dal.members.issueStatement(MEMBER_A, "2026-09"));
    const liveQuote = await withActor(ownerA, purpose, (dal) => dal.cases.issueDocument(CASE_A, { kind: "QUOTE" }));
    assert.equal(Object.hasOwn(liveStatement.snapshot as object, "demonstration"), false);
    assert.equal(Object.hasOwn(liveQuote.snapshot as object, "demonstration"), false);
  });

  it("a contract issued in a parlour that is not live says it is a demonstration, and a live one does not", async () => {
    const demo = await asDemonstration(() =>
      withActor(ownerA, purpose, (dal) => dal.cases.issueDocument(CASE_A, { kind: "CONTRACT" })),
    );
    assert.ok(isPackSnapshot(demo.snapshot));
    assert.equal(demo.snapshot.demonstration, true);

    const live = await withActor(ownerA, purpose, (dal) => dal.cases.issueDocument(CASE_A, { kind: "CONTRACT" }));
    assert.ok(isPackSnapshot(live.snapshot));
    assert.equal(Object.hasOwn(live.snapshot, "demonstration"), false);
    assert.equal(isDemonstrationPaper({ ...live.snapshot, legalName: live.snapshot.branding?.legalName }), false);
  });
});
