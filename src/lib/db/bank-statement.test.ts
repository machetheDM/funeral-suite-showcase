/**
 * The bank statement against the real database, with two parlours: the
 * book it is matched against is this parlour's only, a line is recorded
 * once however often the statement is uploaded, the audit trail keeps the
 * line's fingerprint and never its words, and a made-up statement is never
 * written for a live parlour.
 *
 *   npx tsx --test src/lib/db/bank-statement.test.ts
 */
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { matchStatement, parseStatement } from "@/lib/bank-statement";
import { statementFingerprint } from "@/lib/bank-statement-seal";
import {
  DRIVER_A,
  MEMBER_A,
  MEMBER_B,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const driver: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const context = { purpose: "test: the bank statement", route: "/book/statement" };

const STATEMENT = [
  '"Date","Amount","Balance","Description"',
  '"2026/11/02","200.00","1200.00","FNB APP PAYMENT FROM A-0001 THANDI MOKOENA 2 MONTHS"',
  '"2026/11/03","100.00","1300.00","ACB CREDIT SIPHO NDLOVU"',
].join("\n");

/** Thandi Mokoena (A-0001) on R 100.00 a month since June, paid to September. Sipho Ndlovu is next door, in parlour B. */
async function onCover(): Promise<void> {
  await asOperator(TENANT_A.id, async (q) => {
    await q(`UPDATE "Member" SET "monthlyPremiumCents" = 10000, "createdAt" = '2026-06-01T10:00:00Z' WHERE "id" = $1`, [MEMBER_A]);
    for (const period of ["2026-06", "2026-07", "2026-08", "2026-09"]) {
      await q(
        `INSERT INTO "PremiumEvent" ("id", "tenantId", "memberId", "kind", "amountCents", "period", "method", "createdAt")
         VALUES (gen_random_uuid(), $1, $2, 'RECEIVED', 10000, $3, 'EFT', $4)`,
        [TENANT_A.id, MEMBER_A, period, `${period}-02T10:00:00Z`],
      );
    }
  });
  await asOperator(TENANT_B.id, (q) =>
    q(`UPDATE "Member" SET "monthlyPremiumCents" = 10000, "createdAt" = '2026-06-01T10:00:00Z' WHERE "id" = $1`, [MEMBER_B]),
  );
}

async function matched(actor: Actor) {
  const parsed = parseStatement(STATEMENT);
  const fingerprints = parsed.lines.map((line) => statementFingerprint(actor.tenantId, line));
  const book = await withActor(actor, context, (dal) => dal.statements.book(fingerprints));
  return {
    book,
    parsed,
    matches: matchStatement({ lines: parsed.lines, fingerprints, recorded: new Set(book.recorded), members: book.members, cases: book.cases }),
  };
}

beforeEach(async () => {
  await seedTwoTenants();
  await onCover();
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("matching a statement against the book", () => {
  it("reads this parlour's book only: a payer next door is not found here", async () => {
    const { book, matches } = await matched(ownerA);
    assert.deepEqual(book.members.map((member) => member.id), [MEMBER_A]);
    assert.equal(matches[0].outcome, "MATCHED");
    assert.deepEqual(matches[0].months.map((share) => share.period), ["2026-10", "2026-11"]);
    assert.equal(matches[1].outcome, "NOT_FOUND", "Sipho Ndlovu is parlour B's member");
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'Member' AND "action" = 'READ' AND "meta"->>'for' = 'bank statement'`),
    );
    assert.equal(rows.length, 1);
    assert.equal((rows[0].meta as { lines: number }).lines, 2);
  });

  it("is closed to a driver", async () => {
    await assert.rejects(withActor(driver, context, (dal) => dal.statements.book([])), AccessDeniedError);
    await assert.rejects(withActor(driver, context, (dal) => dal.statements.open()), AccessDeniedError);
  });
});

describe("recording what a person ticked", () => {
  it("records the months a line covers, keeps its fingerprint and not its words, and records it only once", async () => {
    const { matches } = await matched(ownerA);
    const line = matches[0];
    const entry = { fingerprint: line.fingerprint, day: line.line.day, amountCents: line.line.amountCents, member: { id: MEMBER_A } };
    const first = await withActor(ownerA, context, (dal) => dal.statements.record([entry]));
    assert.deepEqual(first.premiums.map((premium) => [premium.period, premium.amountCents, premium.method]), [
      ["2026-10", 10_000, "EFT"],
      ["2026-11", 10_000, "EFT"],
    ]);
    assert.ok(first.premiums.every((premium) => premium.recordedByUserId === USER_A.id), "in the person's name");

    const audit = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'PremiumEvent' AND "action" = 'CREATE' AND "meta" ? 'statementLine'`),
    );
    assert.equal(audit.rows.length, 2);
    assert.ok(audit.rows.every((row) => (row.meta as { statementLine: string }).statementLine === line.fingerprint));
    assert.doesNotMatch(JSON.stringify(audit.rows), /MOKOENA|FNB APP/i, "the bank's words are not kept");

    // Uploaded again: the line shows as recorded, and a second press records nothing.
    const again = await matched(ownerA);
    assert.equal(again.matches[0].outcome, "RECORDED");
    const second = await withActor(ownerA, context, (dal) => dal.statements.record([entry, entry]));
    assert.equal(second.premiums.length, 0);
    assert.deepEqual(second.skipped.map((skip) => skip.reason), [
      "It was recorded from a statement already.",
      "It was recorded from a statement already.",
    ]);
    // And the premiums it wrote are known as the statement's, not taken for a desk copy of the next line.
    assert.ok(again.book.members[0].premiums.filter((premium) => premium.period >= "2026-10").every((premium) => premium.fromStatement));
  });

  it("finds the member by a typed membership number, and says when nobody has it", async () => {
    const { matches } = await matched(ownerA);
    const line = matches[1];
    const base = { fingerprint: line.fingerprint, day: line.line.day, amountCents: line.line.amountCents };
    const missing = await withActor(ownerA, context, (dal) => dal.statements.record([{ ...base, member: { membershipNo: "B-0001" } }]));
    assert.equal(missing.premiums.length, 0);
    assert.match(missing.skipped[0].reason, /No member on this parlour's book has the number B-0001/);
    const typed = await withActor(ownerA, context, (dal) => dal.statements.record([{ ...base, member: { membershipNo: " a-0001 " } }]));
    assert.deepEqual(typed.premiums.map((premium) => [premium.memberId, premium.period]), [[MEMBER_A, "2026-10"]]);
  });

  it("cannot record against another parlour's member", async () => {
    const { matches } = await matched(ownerA);
    const line = matches[1];
    const result = await withActor(ownerA, context, (dal) =>
      dal.statements.record([{ fingerprint: line.fingerprint, day: line.line.day, amountCents: line.line.amountCents, member: { id: MEMBER_B } }]),
    );
    assert.equal(result.premiums.length, 0);
    assert.equal(result.skipped[0].reason, "That member is not on this parlour's book.");
    const { rows } = await asOperator(TENANT_B.id, (q) => q(`SELECT 1 FROM "PremiumEvent" WHERE "memberId" = $1`, [MEMBER_B]));
    assert.equal(rows.length, 0);
  });

  it("is closed to a driver", async () => {
    await assert.rejects(withActor(driver, context, (dal) => dal.statements.record([])), AccessDeniedError);
  });
});

describe("the made-up statement", () => {
  it("is refused in a live parlour and given in a demonstration one", async () => {
    await assert.rejects(withActor(ownerA, context, (dal) => dal.statements.sampleFacts()), AccessDeniedError);
    await setTenantKind(TENANT_B.id, "DEMO");
    try {
      const facts = await withActor(ownerB, context, (dal) => dal.statements.sampleFacts());
      assert.deepEqual(facts.members.map((member) => member.id), [MEMBER_B]);
      assert.equal(facts.parlourName, TENANT_B.name);
      assert.equal((await withActor(ownerB, context, (dal) => dal.statements.open())).demoParlour, true);
    } finally {
      await setTenantKind(TENANT_B.id, "LIVE");
    }
    assert.equal((await withActor(ownerA, context, (dal) => dal.statements.open())).demoParlour, false);
  });
});
