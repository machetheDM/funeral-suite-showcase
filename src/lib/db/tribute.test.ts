/**
 * A tribute is not printed until a person approves the words.
 *
 *   npx tsx --test src/lib/db/tribute.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { lookupTributePage } from "@/lib/auth/lookups";
import { isPackSnapshot } from "@/lib/pack-snapshot";
import { familyStreamUrl, isTributePageSnapshot } from "@/lib/tribute-page";
import { CASE_A, TENANT_A, TENANT_B, USER_A, USER_B, seedTwoTenants, clearFixtures, closeAdminPool } from "./test-support";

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
const purpose = { purpose: "approve tribute wording", route: "/cases" };
const words = "He taught the children of Jane Furse to read.";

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

describe("tribute wording", () => {
  it("leaves an unapproved draft off the printed programme", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.tributes.save(CASE_A, words),
    );
    const programme = await withActor(ownerA, purpose, (dal) =>
      dal.cases.issueDocument(CASE_A, { kind: "PROGRAMME" }),
    );
    assert.ok(isPackSnapshot(programme.snapshot));
    assert.equal(programme.snapshot.tribute, null);
  });

  it("freezes the approved words onto the programme and records who approved them", async () => {
    const draft = await withActor(ownerA, purpose, (dal) => dal.tributes.save(CASE_A, words));
    const approved = await withActor(ownerA, purpose, (dal) => dal.tributes.approve(draft.id));
    assert.equal(approved.approvedByUserId, USER_A.id);
    const programme = await withActor(ownerA, purpose, (dal) =>
      dal.cases.issueDocument(CASE_A, { kind: "PROGRAMME" }),
    );
    assert.ok(isPackSnapshot(programme.snapshot));
    assert.equal(programme.snapshot.tribute, words);
  });

  it("refuses a family page until a person has approved the wording", async () => {
    await withActor(ownerA, purpose, (dal) => dal.tributes.save(CASE_A, words));
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.tributes.publish(CASE_A)),
      /Approve the wording/,
    );
  });

  it("publishes the approved wording as a frozen page and keeps it off the other parlour", async () => {
    const draft = await withActor(ownerA, purpose, (dal) => dal.tributes.save(CASE_A, words));
    await withActor(ownerA, purpose, (dal) => dal.tributes.approve(draft.id));
    const page = await withActor(ownerA, purpose, (dal) => dal.tributes.publish(CASE_A));
    const again = await withActor(ownerA, purpose, (dal) => dal.tributes.publish(CASE_A));
    assert.equal(again.id, page.id);
    assert.equal(page.publishedByUserId, USER_A.id);
    const seen = await lookupTributePage(page.token);
    assert.ok(seen);
    assert.equal(seen.revokedAt, null);
    assert.ok(isTributePageSnapshot(seen.snapshot));
    assert.equal(seen.snapshot.body, words);
    const other = await withActor(ownerB, purpose, (dal) => dal.tributes.current(CASE_A));
    assert.equal(other, null);
  });

  it("withdraws a family page without deleting the wording", async () => {
    const draft = await withActor(ownerA, purpose, (dal) => dal.tributes.save(CASE_A, words));
    await withActor(ownerA, purpose, (dal) => dal.tributes.approve(draft.id));
    const page = await withActor(ownerA, purpose, (dal) => dal.tributes.publish(CASE_A));
    const withdrawn = await withActor(ownerA, purpose, (dal) => dal.tributes.withdraw(page.id));
    assert.ok(withdrawn.revokedAt);
    const seen = await lookupTributePage(page.token);
    assert.ok(seen);
    assert.ok(seen.revokedAt);
    assert.ok(isTributePageSnapshot(seen.snapshot));
    assert.equal(seen.snapshot.body, words);
  });

  it("puts a YouTube link on the family page and refuses a link this app would have to host", async () => {
    const draft = await withActor(ownerA, purpose, (dal) => dal.tributes.save(CASE_A, words));
    await withActor(ownerA, purpose, (dal) => dal.tributes.approve(draft.id));
    const page = await withActor(ownerA, purpose, (dal) => dal.tributes.publish(CASE_A));
    const linked = await withActor(ownerA, purpose, (dal) =>
      dal.tributes.setStream(CASE_A, "https://youtu.be/abc123"),
    );
    assert.equal(linked.streamUrl, familyStreamUrl("https://youtu.be/abc123"));
    const seen = await lookupTributePage(page.token);
    assert.ok(seen);
    assert.ok(isTributePageSnapshot(seen.snapshot));
    assert.equal(
      familyStreamUrl(String((seen.snapshot as { streamUrl?: string }).streamUrl ?? "")),
      "https://youtu.be/abc123",
    );
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.tributes.setStream(CASE_A, "https://example.com/live")),
      /YouTube, Facebook, or Vimeo/,
    );
  });
});
