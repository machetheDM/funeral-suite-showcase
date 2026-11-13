/**
 * Everybody in a trial is made up, and the database says so whatever the
 * application does (migration 20261010120100): every name starts with
 * DEMO, every number is from 082 000 0000 to 082 000 9999, and the made-up
 * office sign-in the seeded history is credited to can never sign in. A
 * live parlour is untouched by any of it.
 *
 * The office's own side is here too: through the data layer, DEMO is put in
 * front of a name typed without it, a number outside the block is refused
 * in a sentence, and the owner's Account page lists the made-up sign-in
 * with nothing to switch on.
 *
 *   npx tsx --test src/lib/db/trial-people.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { withActor } from "./dal";
import { ColleagueSignIns, splitColleagues } from "@/app/account/colleagues";
import { EXAMPLE_SIGN_IN_LINE, EXAMPLE_SIGN_IN_REFUSAL, TRIAL_PHONE_REFUSAL, TrialPhoneRefusal } from "@/lib/trial/marks";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  CASE_A,
  MEMBER_A,
  MEMBER_T,
  TENANT_A,
  TENANT_T,
  USER_A,
  USER_T,
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTrialFixture,
  seedTwoTenants,
  type Query,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerT: Actor = { userId: USER_T.id, tenantId: TENANT_T.id, email: USER_T.email, role: "OWNER" };

const NAMED_DEMO = /In a trial parlour every person is made up, and the name starts with DEMO\./;
const MADE_UP_NUMBER = /In a trial parlour a phone number is a made-up one, from 082 000 0000 to 082 000 9999\./;
const STAYS_EXAMPLE = /A made-up example sign-in stays one, and no sign-in becomes one\./;

const purpose = { purpose: "test the people in a trial", route: "/book" };

const OFFICE = "3333eee2-3333-4333-8333-333333333333";
const CASE_T = "3333cccc-3333-4333-8333-333333333333";

let app: Pool;

const violates = (constraint: string) => (error: unknown) => (error as { constraint?: string }).constraint === constraint;

const SCENARIOS = [
  "PAID_UP",
  "JOINED_THIS_MONTH",
  "MISSED_MAY_PHONE",
  "MISSED_MAY_NOT_PHONE",
  "BEHIND_EARLIER",
  "OWN_COVER_CLAIM",
  "ARRANGING_FUNERAL",
  "AFTER_FUNERAL_OR_CLAIM",
  "ASKED_TO_STOP",
  "NOT_ON_COVER",
];
let added = 0;

/**
 * A trial member and their tag, as the office's own role writes them, in
 * the next scenario round, so a test that adds several stays under the cap
 * of two a scenario, which is not what is tested here.
 */
function addTrialMember(fullName: string, phone: string | null = null): Promise<string> {
  const scenario = SCENARIOS[added++ % SCENARIOS.length];
  return asTenant(app, TENANT_T.id, async (q) => {
    const id = randomUUID();
    await q(
      `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName", "messagePhone") VALUES ($1, $2, $3, $4, $5)`,
      [id, TENANT_T.id, `DEMO-${id.slice(0, 6)}`, fullName, phone],
    );
    await q(
      `INSERT INTO "TrialAccountHolder" ("id", "tenantId", "memberId", "scenario", "origin", "addedByUserId")
       VALUES (gen_random_uuid(), $1, $2, $3::"TrialScenario", 'STAFF', $4)`,
      [TENANT_T.id, id, scenario, USER_T.id],
    );
    return id;
  });
}

/** A first call's three rows, as the office's own role writes them. */
async function firstCall(
  q: Query,
  tenantId: string,
  caseId: string,
  people: { deceased: string; informant: string; phone: string },
): Promise<void> {
  await q(`INSERT INTO "Case" ("id", "tenantId", "reference", "status") VALUES ($1, $2, $3, 'OPEN')`, [
    caseId,
    tenantId,
    `C-${caseId.slice(0, 4)}`,
  ]);
  await q(`INSERT INTO "Deceased" ("id", "tenantId", "caseId", "fullName") VALUES (gen_random_uuid(), $1, $2, $3)`, [
    tenantId,
    caseId,
    people.deceased,
  ]);
  await q(
    `INSERT INTO "Informant" ("id", "tenantId", "caseId", "fullName", "phone", "relationship", "contactConsent")
     VALUES (gen_random_uuid(), $1, $2, $3, $4, 'Child', true)`,
    [tenantId, caseId, people.informant, people.phone],
  );
}

before(async () => {
  app = appPool();
});

beforeEach(async () => {
  await seedTwoTenants();
  await seedTrialFixture();
});

after(async () => {
  await clearFixtures();
  await app.end();
  await closeAdminPool();
  await disconnect();
});

describe("the people in a trial", () => {
  it("in a trial parlour a member, a dependant, a deceased and an informant are named starting with DEMO", async () => {
    await assert.rejects(() => addTrialMember("Mpho Sebothoma"), NAMED_DEMO);
    // Not "Demo", and not DEMO run into the name: the mark is a word of its own.
    await assert.rejects(() => addTrialMember("Demo Mpho Sebothoma"), NAMED_DEMO);
    await assert.rejects(() => addTrialMember("DEMOMpho Sebothoma"), NAMED_DEMO);
    const member = await addTrialMember("DEMO Mpho Sebothoma");
    // And it stays marked when the name is corrected.
    await assert.rejects(
      () => asTenant(app, TENANT_T.id, (q) => q(`UPDATE "Member" SET "fullName" = 'Mpho Sebothoma' WHERE "id" = $1`, [member])),
      NAMED_DEMO,
    );

    const dependant = (name: string) =>
      asTenant(app, TENANT_T.id, (q) =>
        q(
          `INSERT INTO "Dependant" ("id", "tenantId", "memberId", "fullName", "relation") VALUES (gen_random_uuid(), $1, $2, $3, 'SPOUSE')`,
          [TENANT_T.id, member, name],
        ),
      );
    await assert.rejects(() => dependant("Lerato Sebothoma"), NAMED_DEMO);
    await dependant("DEMO Lerato Sebothoma");

    const call = (deceased: string, informant: string) =>
      asTenant(app, TENANT_T.id, (q) => firstCall(q, TENANT_T.id, CASE_T, { deceased, informant, phone: "082 000 0802" }));
    await assert.rejects(() => call("Dikeledi Sefara", "DEMO Neo Sefara"), NAMED_DEMO);
    await assert.rejects(() => call("DEMO Dikeledi Sefara", "Neo Sefara"), NAMED_DEMO);
    await call("DEMO Dikeledi Sefara", "DEMO Neo Sefara");
  });

  it("in a trial parlour an anniversary contact and a referral are named starting with DEMO and numbered from the block", async () => {
    await asTenant(app, TENANT_T.id, (q) =>
      firstCall(q, TENANT_T.id, CASE_T, { deceased: "DEMO Dikeledi Sefara", informant: "DEMO Neo Sefara", phone: "082 000 0802" }),
    );
    const anniversary = (name: string, phone: string | null) =>
      asTenant(app, TENANT_T.id, (q) =>
        q(
          `INSERT INTO "AnniversaryOptIn" ("id", "tenantId", "caseId", "fullName", "phone", "monthDay")
           VALUES (gen_random_uuid(), $1, $2, $3, $4, '10-10')`,
          [TENANT_T.id, CASE_T, name, phone],
        ),
      );
    await assert.rejects(() => anniversary("Neo Sefara", null), NAMED_DEMO);
    await assert.rejects(() => anniversary("DEMO Neo Sefara", "082 123 4567"), MADE_UP_NUMBER);
    await anniversary("DEMO Neo Sefara", "082 000 0802");

    const review = (name: string | null, phone: string | null) =>
      asTenant(app, TENANT_T.id, (q) =>
        q(
          `INSERT INTO "CaseReview" ("id", "tenantId", "caseId", "body", "referralName", "referralPhone")
           VALUES (gen_random_uuid(), $1, $2, 'Made up for the trial.', $3, $4)`,
          [TENANT_T.id, CASE_T, name, phone],
        ),
      );
    await assert.rejects(() => review("Puleng Masemola", null), NAMED_DEMO);
    await assert.rejects(() => review("DEMO Puleng Masemola", "+27831234567"), MADE_UP_NUMBER);
    // No referral at all is no person at all.
    await review(null, null);
    await review("DEMO Puleng Masemola", "+27820000402");
  });

  it("refuses a trial phone number outside 082 000 0000 to 082 000 9999, for a member and an informant", async () => {
    for (const phone of ["+27821234567", "0821234567", "082 001 0000", "+2782000123", "+278200001234", "072 000 0101"]) {
      await assert.rejects(() => addTrialMember("DEMO Kabelo Mashile", phone), MADE_UP_NUMBER, phone);
    }
    // As the office stores it, as somebody types it, and with brackets and dashes.
    for (const phone of ["+27820000201", "27820000201", "082 000 0201", "(082) 000-0201"]) {
      await addTrialMember("DEMO Kabelo Mashile", phone);
    }
    // And a number given later is held to it too.
    await assert.rejects(
      () =>
        asTenant(app, TENANT_T.id, (q) =>
          q(`UPDATE "Member" SET "messagePhone" = '+27821234567' WHERE "id" = $1`, [MEMBER_T]),
        ),
      MADE_UP_NUMBER,
    );
    await assert.rejects(
      () =>
        asTenant(app, TENANT_T.id, (q) =>
          firstCall(q, TENANT_T.id, CASE_T, { deceased: "DEMO Grace Mogale", informant: "DEMO Johannes Mogale", phone: "082 555 0601" }),
        ),
      MADE_UP_NUMBER,
    );
    await asTenant(app, TENANT_T.id, (q) =>
      firstCall(q, TENANT_T.id, CASE_T, { deceased: "DEMO Grace Mogale", informant: "DEMO Johannes Mogale", phone: "082 000 0601" }),
    );
  });

  it("a live parlour takes any name and any South African mobile number, as before", async () => {
    await asTenant(app, TENANT_A.id, async (q) => {
      await q(
        `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName", "messagePhone") VALUES ($1, $2, 'A-0009', 'Mpho Sebothoma', '+27821234567')`,
        [randomUUID(), TENANT_A.id],
      );
      await q(
        `INSERT INTO "Dependant" ("id", "tenantId", "memberId", "fullName", "relation") VALUES (gen_random_uuid(), $1, $2, 'Lerato Sebothoma', 'SPOUSE')`,
        [TENANT_A.id, MEMBER_A],
      );
      await q(
        `INSERT INTO "Informant" ("id", "tenantId", "caseId", "fullName", "phone", "relationship", "contactConsent")
         VALUES (gen_random_uuid(), $1, $2, 'Neo Sefara', '083 123 4567', 'Child', true)`,
        [TENANT_A.id, CASE_A],
      );
    });
    // And through the office's own form, as it always has: the number
    // taken, and a name kept exactly as typed, with nothing put in front.
    await withActor(ownerA, { purpose: "record a member's number", route: "/book" }, (dal) =>
      dal.members.setMessageContact(MEMBER_A, { phone: "072 555 0101", smsConsent: true, whatsappConsent: false }),
    );
    const live = await withActor(ownerA, purpose, async (dal) => {
      const member = await dal.members.create({ membershipNo: "A-0010", fullName: "Kabelo Sithole", monthlyPremiumCents: 8_000 });
      const dependant = await dal.members.addDependant(member.id, { fullName: "Dineo Sithole", relation: "CHILD" });
      return [member.fullName, dependant.fullName];
    });
    assert.deepEqual(live, ["Kabelo Sithole", "Dineo Sithole"]);
  });

  it("the office puts DEMO in front of a name typed in a trial without it, and never twice", async () => {
    const written = await withActor(ownerT, purpose, async (dal) => {
      const typed = await dal.members.create({
        membershipNo: "DEMO-11A",
        fullName: "  Thabo Nkosi ",
        monthlyPremiumCents: 8_000,
        trialScenario: "JOINED_THIS_MONTH",
      });
      const marked = await dal.members.create({
        membershipNo: "DEMO-11B",
        fullName: "DEMO Lerato Nkosi",
        monthlyPremiumCents: 8_000,
        trialScenario: "JOINED_THIS_MONTH",
      });
      const dependants = [
        await dal.members.addDependant(typed.id, { fullName: "Kamogelo Nkosi", relation: "CHILD" }),
        await dal.members.addDependant(typed.id, { fullName: "DEMO Oratile Nkosi", relation: "CHILD" }),
      ];
      // A first call, and so an intake draft, which becomes a case this way.
      const kase = await dal.cases.openFromFirstCall({
        deceased: { fullName: "Dikeledi Sefara" },
        informant: { fullName: "DEMO Neo Sefara", phone: "082 000 0802", contactConsent: true, marketingConsent: false },
        collection: { collectFrom: "District hospital (DEMO)", deliverTo: "The parlour (DEMO)" },
      });
      const anniversary = await dal.anniversaries.record(kase.id, { fullName: "Neo Sefara", phone: "082 000 0802", monthDay: "10-10" });
      const review = await dal.reviews.record(kase.id, {
        body: "Made up for the trial.",
        referralName: "Puleng Masemola",
        referralPhone: "+27820000402",
      });
      // Somebody who gives no referral names nobody.
      const unnamed = await dal.reviews.record(kase.id, { body: "Made up for the trial." });
      return {
        members: [typed.fullName, marked.fullName],
        dependants: dependants.map((person) => person.fullName),
        deceased: kase.deceased?.fullName,
        informant: kase.informant?.fullName,
        anniversary: anniversary.fullName,
        referral: review.referralName,
        noReferral: unnamed.referralName,
      };
    });
    assert.deepEqual(written, {
      members: ["DEMO Thabo Nkosi", "DEMO Lerato Nkosi"],
      dependants: ["DEMO Kamogelo Nkosi", "DEMO Oratile Nkosi"],
      deceased: "DEMO Dikeledi Sefara",
      informant: "DEMO Neo Sefara",
      anniversary: "DEMO Neo Sefara",
      referral: "DEMO Puleng Masemola",
      noReferral: null,
    });
  });

  it("the office refuses a number outside the made-up block in its own sentence, for a member, an informant, an anniversary contact and a referral", async () => {
    const refused = (error: unknown) => error instanceof TrialPhoneRefusal && error.message === TRIAL_PHONE_REFUSAL;
    const office = <T>(fn: (dal: Parameters<Parameters<typeof withActor>[2]>[0]) => Promise<T>) =>
      withActor(ownerT, purpose, fn);
    // A real-looking number, and one that is no number at all: in a trial
    // both are answered with the block, not with how to write a real one.
    for (const phone of ["082 123 4567", "12345"]) {
      await assert.rejects(
        () => office((dal) => dal.members.setMessageContact(MEMBER_T, { phone, smsConsent: true, whatsappConsent: false })),
        refused,
        phone,
      );
    }
    const call = (phone: string) =>
      office((dal) =>
        dal.cases.openFromFirstCall({
          deceased: { fullName: "Grace Mogale" },
          informant: { fullName: "Johannes Mogale", phone, contactConsent: true, marketingConsent: false },
          collection: { collectFrom: "District hospital (DEMO)", deliverTo: "The parlour (DEMO)" },
        }),
      );
    await assert.rejects(() => call("083 123 4567"), refused);
    const kase = await call("082 000 0601");
    await assert.rejects(
      () => office((dal) => dal.anniversaries.record(kase.id, { fullName: "Johannes Mogale", phone: "+27831234567", monthDay: "10-10" })),
      refused,
    );
    await assert.rejects(
      () =>
        office((dal) =>
          dal.reviews.record(kase.id, { body: "Made up for the trial.", referralName: "Masego Tau", referralPhone: "072 000 0602" }),
        ),
      refused,
    );
    // Nothing refused was written, and the number in the block was.
    const counts = await asTenant(app, TENANT_T.id, async (q) => ({
      cases: Number((await q(`SELECT count(*)::int AS n FROM "Case"`)).rows[0].n),
      anniversaries: Number((await q(`SELECT count(*)::int AS n FROM "AnniversaryOptIn"`)).rows[0].n),
      reviews: Number((await q(`SELECT count(*)::int AS n FROM "CaseReview"`)).rows[0].n),
      phone: (await q(`SELECT "messagePhone" FROM "Member" WHERE "id" = $1`, [MEMBER_T])).rows[0].messagePhone,
    }));
    assert.deepEqual(counts, { cases: 1, anniversaries: 0, reviews: 0, phone: null });
    const kept = await office((dal) =>
      dal.members.setMessageContact(MEMBER_T, { phone: "082 000 0101", smsConsent: true, whatsappConsent: false }),
    );
    assert.equal(kept.messagePhone, "+27820000101");
  });
});

describe("the made-up office sign-in", () => {
  /** Office (DEMO), as the trial script writes it: no password, switched off, made up. */
  async function addOffice(): Promise<void> {
    await asOperator(TENANT_T.id, (q) =>
      q(
        `INSERT INTO "User" ("id", "tenantId", "email", "name", "role", "passwordHash", "disabledAt", "exampleOnly")
         VALUES ($1, $2, 'office@trial-test-parlour.invalid', 'Office (DEMO)', 'STAFF', NULL, app_now_utc(), true)`,
        [OFFICE, TENANT_T.id],
      ),
    );
  }

  async function office(): Promise<Record<string, unknown>> {
    return asOperator(TENANT_T.id, async (q) => {
      const { rows } = await q(
        `SELECT "passwordHash", "disabledAt" IS NOT NULL AS disabled, "exampleOnly" FROM "User" WHERE "id" = $1`,
        [OFFICE],
      );
      return rows[0];
    });
  }

  it("a made-up office sign-in cannot be given a password or switched back on, by the owner or in the database", async () => {
    // Not even written that way.
    for (const [hash, disabled] of [
      ["$argon2id$v=19$m=65536,t=3,p=4$x$y", true],
      [null, false],
    ] as const) {
      await assert.rejects(
        () =>
          asOperator(TENANT_T.id, (q) =>
            q(
              `INSERT INTO "User" ("id", "tenantId", "email", "name", "role", "passwordHash", "disabledAt", "exampleOnly")
               VALUES ($1, $2, 'office@trial-test-parlour.invalid', 'Office (DEMO)', 'STAFF', $3,
                       CASE WHEN $4 THEN app_now_utc() END, true)`,
              [OFFICE, TENANT_T.id, hash, disabled],
            ),
          ),
        violates("User_example_cannot_sign_in"),
      );
    }
    await addOffice();

    // The owner, through the Account page's own calls, refused by the data
    // layer in its own words, matched exactly: a refusal for any other
    // reason (a role, a lookup, a password rule) must not pass for it. The
    // CHECK behind it is proved below in SQL.
    const madeUpCannotSignIn = (error: unknown) => error instanceof Error && error.message === EXAMPLE_SIGN_IN_REFUSAL;
    await assert.rejects(
      () =>
        withActor(ownerT, { purpose: "set a colleague's password", route: "/account" }, (dal) =>
          dal.account.setColleaguePassword(OFFICE, "a long enough password"),
        ),
      madeUpCannotSignIn,
    );
    for (const enabled of [true, false]) {
      await assert.rejects(
        () =>
          withActor(ownerT, { purpose: "switch a colleague on or off", route: "/account" }, (dal) =>
            dal.account.setColleagueAccess(OFFICE, enabled),
          ),
        madeUpCannotSignIn,
      );
    }

    // The application's own role, and the operator, in SQL.
    await assert.rejects(
      () => asTenant(app, TENANT_T.id, (q) => q(`UPDATE "User" SET "passwordHash" = 'x' WHERE "id" = $1`, [OFFICE])),
      violates("User_example_cannot_sign_in"),
    );
    await assert.rejects(
      () => asOperator(TENANT_T.id, (q) => q(`UPDATE "User" SET "disabledAt" = NULL WHERE "id" = $1`, [OFFICE])),
      violates("User_example_cannot_sign_in"),
    );
    // Nor by first saying it is not made up after all.
    await assert.rejects(
      () =>
        asOperator(TENANT_T.id, (q) =>
          q(`UPDATE "User" SET "exampleOnly" = false, "passwordHash" = 'x', "disabledAt" = NULL WHERE "id" = $1`, [OFFICE]),
        ),
      STAYS_EXAMPLE,
    );
    assert.deepEqual(await office(), { passwordHash: null, disabled: true, exampleOnly: true });

    // And no real sign-in becomes one: the owner's own record stays theirs.
    await assert.rejects(
      () => asOperator(TENANT_T.id, (q) => q(`UPDATE "User" SET "exampleOnly" = true WHERE "id" = $1`, [USER_T.id])),
      STAYS_EXAMPLE,
    );
  });

  it("the owner's colleague list shows the made-up office sign-in without a password or access control", async () => {
    await addOffice();
    const listed = await withActor(ownerT, { purpose: "list people who can be given a password", route: "/account" }, async (dal) => {
      const added = await dal.account.addColleague({
        name: "Lebo Moloto",
        email: "lebo@trial-test-parlour.invalid",
        role: "STAFF",
        password: "a long enough password",
      });
      return { added, people: await dal.account.listColleagues() };
    });
    const office = listed.people.find((person) => person.id === OFFICE);
    assert.ok(office, "the made-up office sign-in is not listed");
    assert.deepEqual(
      { name: office.name, exampleOnly: office.exampleOnly, ended: office.disabledAt !== null },
      { name: "Office (DEMO)", exampleOnly: true, ended: true },
    );
    assert.equal(listed.people.find((person) => person.id === listed.added.id)?.exampleOnly, false);

    // The password form is offered only the people who can sign in.
    assert.deepEqual(
      splitColleagues(listed.people).colleagues.map((person) => person.id),
      [listed.added.id],
    );
    // The list draws a switch for the colleague and none for the made-up
    // sign-in, which is said in words instead.
    const html = renderToStaticMarkup(createElement(ColleagueSignIns, { people: listed.people }));
    assert.match(html, new RegExp(`value="${listed.added.id}"`));
    assert.doesNotMatch(html, new RegExp(OFFICE));
    assert.ok(html.includes(`Office (DEMO)</span>: ${EXAMPLE_SIGN_IN_LINE.replace(/'/g, "&#x27;")}`), html);
  });
});
