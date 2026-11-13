/**
 * The trial guide through the data access layer: there only in a trial, one
 * audit row of counts for a visit, a driver refused, each holder read by the
 * same functions the member page and the follow-up list use, the trial's
 * first day read from its tenant row, and the owner's setup ticked only
 * when the records are there. The readings
 * themselves are tested without a database in src/lib/trial/guide.test.ts.
 *
 *   npx tsx --test src/lib/db/trial-guide.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { memberStanding, previousPremiumPeriod, standingLabel } from "@/lib/book-position";
import { dayWords, parlourDayOf } from "@/lib/parlour-time";
import { buildGuide, describeHolder, setupDone } from "@/lib/trial/guide";
import {
  MEMBER_T,
  MEMBER_T_NAME,
  TENANT_A,
  TENANT_T,
  USER_A,
  USER_T,
  asOperator,
  clearFixtures,
  closeAdminPool,
  saveFixtureTemplate,
  seedTrialFixture,
  seedTwoTenants,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerT: Actor = { userId: USER_T.id, tenantId: TENANT_T.id, email: USER_T.email, role: "OWNER" };
const staffT: Actor = { ...ownerT, role: "STAFF" };
const driverT: Actor = { ...ownerT, role: "DRIVER" };

const purpose = { purpose: "read the trial guide and how each made-up account holder reads now", route: "/trial" };
const CURRENT = parlourDayOf(new Date()).slice(0, 7);
const PREVIOUS = previousPremiumPeriod(CURRENT) as string;
const TWO_BACK = previousPremiumPeriod(PREVIOUS) as string;

function guide(actor: Actor = ownerT) {
  return withActor(actor, purpose, (dal) => dal.trial.guide());
}

async function auditRows(actor: Actor) {
  return withActor(actor, { purpose: "read the test's audit rows" }, (dal) =>
    dal.unaudited.auditLog.findMany({ where: { route: "/trial" }, orderBy: { at: "asc" } }),
  );
}

/**
 * A holder the staff enrol in scenario 3, with a number and permission to
 * be phoned, then moved back to two months ago with the month before last
 * paid: Lapsed, and under To phone. Time is never faked in the product; a
 * test may date a row, as the trial script does.
 */
async function staffHolderLapsed(): Promise<string> {
  const id = await withActor(ownerT, { purpose: "enrol a member on the book", route: "/book" }, async (dal) => {
    const member = await dal.members.create({
      membershipNo: "OWN-1",
      fullName: "Lesedi Own",
      monthlyPremiumCents: 15_000,
      trialScenario: "MISSED_MAY_PHONE",
    });
    await dal.members.setMessageContact(member.id, {
      phone: "082 000 0991",
      smsConsent: true,
      whatsappConsent: false,
      callConsent: true,
    });
    await dal.members.recordPremium(member.id, {
      kind: "RECEIVED",
      method: "CASH",
      period: TWO_BACK,
      amountCents: 15_000,
    });
    return member.id;
  });
  await asOperator(TENANT_T.id, (q) =>
    q(`UPDATE "Member" SET "createdAt" = $1 WHERE "id" = $2`, [`${TWO_BACK}-02T08:00:00Z`, id]),
  );
  return id;
}

before(async () => {
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
  await seedTrialFixture();
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("the trial guide, through the data access layer", () => {
  it("has no guide in a live parlour or the demonstration parlour", async () => {
    assert.equal(await guide(ownerA), null);
    await setTenantKind(TENANT_A.id, "DEMO");
    try {
      assert.equal(await guide(ownerA), null);
    } finally {
      await setTenantKind(TENANT_A.id, "LIVE");
    }
    // Nothing was read, so nothing is recorded as read.
    assert.deepEqual(await auditRows(ownerA), []);
  });

  it("writes one audit row with counts only", async () => {
    await staffHolderLapsed();
    const facts = await guide(staffT);
    assert.ok(facts);
    assert.equal(facts.holders.length, 2);
    const rows = await auditRows(ownerT);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, "READ");
    assert.equal(rows[0].entity, "Member");
    assert.equal(rows[0].entityId, null);
    assert.deepEqual(rows[0].meta, { trialGuide: true, holders: 2, staffAdded: 1, cases: 0 });
    // Without the row's own id and time, which are made fresh each run: a
    // time ending .082Z, or an id with 082 in it, read as a phone number.
    const written: Record<string, unknown> = { ...rows[0] };
    delete written.id;
    delete written.at;
    assert.doesNotMatch(JSON.stringify(written), /DEMO|Lesedi|Holder|OWN-1|082|\+27/);
  });

  it("refuses a driver and records it", async () => {
    await assert.rejects(() => guide(driverT), AccessDeniedError);
    const rows = await auditRows(ownerT);
    assert.deepEqual(
      rows.map((row) => [row.action, row.entity, (row.meta as { role?: string } | null)?.role]),
      [["ACCESS_DENIED", "Member", "DRIVER"]],
    );
  });

  it("shows each holder's reading from the same functions as the member page and the follow-up list", async () => {
    const own = await staffHolderLapsed();
    const now = new Date();
    const facts = await guide();
    assert.ok(facts);
    const { list, files } = await withActor(ownerT, { purpose: "compare", route: "/follow-up" }, async (dal) => ({
      list: await dal.followUp.list(),
      files: await Promise.all([own, MEMBER_T].map((id) => dal.members.file(id))),
    }));

    for (const file of files) {
      assert.ok(file);
      const holder = facts.holders.find((row) => row.memberId === file.id);
      assert.ok(holder, file.fullName);
      const reading = describeHolder(holder, now, facts.settings);
      // The member page's standing, worked out as that page does.
      const onPage = memberStanding({
        monthlyPremiumCents: file.monthlyPremiumCents,
        events: file.premiums,
        currentPeriod: CURRENT,
        joinedPeriod: parlourDayOf(file.createdAt).slice(0, 7),
      });
      assert.equal(reading.standing, standingLabel(onPage), file.fullName);
      // And the follow-up list's place for the same member.
      const toPhone = list.toPhone.some((row) => row.memberId === file.id);
      assert.equal(reading.followUp === "To phone", toPhone, `${file.fullName}: ${reading.followUp}`);
    }

    const ownHolder = facts.holders.find((row) => row.memberId === own)!;
    assert.deepEqual(
      [ownHolder.fullName, ownHolder.origin, ownHolder.scenario],
      ["DEMO Lesedi Own", "STAFF", "MISSED_MAY_PHONE"],
    );
    assert.deepEqual(
      [describeHolder(ownHolder, now, facts.settings).standing, describeHolder(ownHolder, now, facts.settings).followUp],
      ["Lapsed", "To phone"],
    );
    const seeded = facts.holders.find((row) => row.memberId === MEMBER_T)!;
    assert.deepEqual([seeded.fullName, seeded.origin], [MEMBER_T_NAME, "SEEDED"]);
    assert.equal(describeHolder(seeded, now, facts.settings).standing, "Due");

    // The staff's own holder is on its scenario's card, with room for one more.
    const built = buildGuide(facts, now);
    const card = built.scenarios.find((row) => row.scenario.key === "MISSED_MAY_PHONE")!;
    assert.deepEqual(
      card.staff.map((row) => row.facts.memberId),
      [own],
    );
    assert.equal(card.room, 1);
    assert.deepEqual(
      card.staff[0].steps.map((step) => [step.key, step.done]),
      [
        ["MAY_BE_PHONED", true],
        ["READS_LAPSED", true],
        ["REACHED_CALL", false],
        ["LAST_MONTH_AFTER_CALL", false],
      ],
    );
  });

  it("gives the guide the trial's first day from the tenant row, so it says the 1st the trial has crossed", async () => {
    // Opened today: no 1st crossed yet.
    const opened = await guide();
    assert.ok(opened);
    assert.equal(opened.startedOn, parlourDayOf(new Date()));
    assert.equal(buildGuide(opened, new Date()).turned, null);

    // Opened on the 20th of last month, as the trial script would have
    // written it then: this month's 1st has been crossed.
    await asOperator(TENANT_T.id, (q) =>
      q(`UPDATE "Tenant" SET "createdAt" = $1 WHERE "id" = $2`, [`${PREVIOUS}-20T08:00:00Z`, TENANT_T.id]),
    );
    const crossed = await guide();
    assert.ok(crossed);
    assert.equal(crossed.startedOn, `${PREVIOUS}-20`);
    assert.deepEqual(buildGuide(crossed, new Date()).turned, { day: `${CURRENT}-01`, from: PREVIOUS });
  });

  it("says on the guide who decided a claim and on what day, from the claim's own record", async () => {
    const dueBy = new Date(Date.now() + 5 * 86_400_000);
    const claimId = await withActor(ownerT, { purpose: "open a claim", route: "/book" }, async (dal) => {
      const claim = await dal.members.openClaim(MEMBER_T, { slaDueAt: dueBy });
      return claim.id;
    });
    const claimsNow = async () => {
      const facts = await guide();
      assert.ok(facts);
      const holder = facts.holders.find((row) => row.memberId === MEMBER_T)!;
      return describeHolder(holder, new Date(), facts.settings).claims;
    };
    assert.deepEqual(await claimsNow(), [`Claim open, decide by ${dayWords(parlourDayOf(dueBy))}`]);

    // The owner decides. The guide says so, with the name as recorded: the
    // open-funeral hold that keeps the other readings still would otherwise
    // leave the decision no mark there.
    await withActor(ownerT, { purpose: "decide a claim", route: "/book" }, (dal) =>
      dal.members.decideClaim(claimId, { status: "DECLINED", basis: "The death was inside the waiting period." }),
    );
    assert.deepEqual(await claimsNow(), [`Claim declined on ${dayWords(parlourDayOf(new Date()))} by ${USER_T.name}`]);
  });

  it("shows the owner's setup as done only when the records show it", async () => {
    const before = await guide();
    assert.ok(before);
    assert.deepEqual(
      setupDone(before.setup).map((item) => item.done),
      [false, false, false, false],
    );

    // One kind of wording is not both, and a removed stand-in is no stand-in.
    await saveFixtureTemplate(TENANT_T.id, "PREMIUM_RECEIVED", "Thank you, {name}. {amount} for {month} was received by {parlour}.");
    await asOperator(TENANT_T.id, async (q) => {
      await q(
        `INSERT INTO "MessageStandIn" ("id", "tenantId", "name", "phone", "channel", "removedAt")
         VALUES (gen_random_uuid(), $1, 'Lerato at the desk', '+27820000990', 'SMS', now())`,
        [TENANT_T.id],
      );
      await q(`UPDATE "TenantBranding" SET "address" = '12 Church Street, Marble Hall' WHERE "tenantId" = $1`, [
        TENANT_T.id,
      ]);
    });
    const partly = await guide();
    assert.deepEqual(
      setupDone(partly!.setup).map((item) => item.done),
      [false, false, false, false],
    );

    await saveFixtureTemplate(TENANT_T.id, "MISSED_PREMIUM", "{name}, nothing is recorded for {month} yet. {how_to_pay}");
    await asOperator(TENANT_T.id, async (q) => {
      await q(
        `INSERT INTO "MessageStandIn" ("id", "tenantId", "name", "phone", "channel")
         VALUES (gen_random_uuid(), $1, 'Lerato at the desk', '+27820000990', 'SMS')`,
        [TENANT_T.id],
      );
      await q(
        `INSERT INTO "User" ("id", "tenantId", "email", "name", "role") VALUES ($1, $2, $3, 'Lerato', 'STAFF')`,
        [randomUUID(), TENANT_T.id, `lerato-${randomUUID()}@trial-test.invalid`],
      );
      await q(`UPDATE "TenantBranding" SET "phone" = '013 000 0000' WHERE "tenantId" = $1`, [TENANT_T.id]);
    });
    const after = await guide();
    assert.deepEqual(
      setupDone(after!.setup).map((item) => item.done),
      [true, true, true, true],
    );
  });
});
