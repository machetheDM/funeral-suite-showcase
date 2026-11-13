/**
 * A trial's account holders and their scenarios, in the database
 * (migration 20261010120100): two seeded by the trial script in each
 * scenario, at most two more added by staff, none after the trial ends,
 * and nobody in a trial outside a scenario. These hold whatever the
 * application says: the first four groups write raw SQL, as the
 * application's own role or as the operator, and none of it goes through
 * the data layer, except the live enrolment, which is the point of that
 * test.
 *
 * The last group is the office's side of the same rules: the book's enrol
 * form, through the data layer, which asks for the scenario, puts DEMO in
 * front of the name, and refuses in a plain sentence before the database
 * refuses in its own words.
 *
 *   npx tsx --test src/lib/db/trial-holders.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { addParlourDays, dayWords, parlourDayOf } from "@/lib/parlour-time";
import { TRIAL_PHONE_REFUSAL, TrialPhoneRefusal } from "@/lib/trial/marks";
import {
  SCENARIO_REQUIRED,
  SCENARIO_TRIAL_ONLY,
  TrialScenarioFullError,
  scenarioChoices,
  type TrialScenarioName,
} from "@/lib/trial/scenarios";
import { TrialEndedError } from "@/lib/trial/ended";
import {
  MEMBER_A,
  MEMBER_T,
  TENANT_A,
  TENANT_B,
  TENANT_T,
  USER_A,
  USER_T,
  appPool,
  asMember,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTrialFixture,
  seedTwoTenants,
  setTenantKind,
  type Query,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerT: Actor = { userId: USER_T.id, tenantId: TENANT_T.id, email: USER_T.email, role: "OWNER" };
const enrolPurpose = { purpose: "enrol a member on the book", route: "/book" };

const STAFF_FULL = /A trial parlour adds at most two account holders to each scenario\./;
const SEEDED_FULL = /A trial parlour is seeded with two account holders in each scenario\./;
const TRIAL_ONLY = /A scenario belongs to a trial parlour only\./;
const NO_SCENARIO = /In a trial parlour every account holder belongs to a scenario\. Add them from the trial guide\./;
const ONLY_THE_SCRIPT = /Only the trial script marks an account holder as seeded\./;
const ENDED = /This trial has ended\. It takes no new account holders\./;
const KEEPS_ITS_ID =
  /An account holder in a trial parlour keeps the id they were added with, so no scenario can be moved onto somebody else\./;
const SAME_PARLOUR = /A transaction that adds an account holder ends in the parlour it added them to\./;

let app: Pool;
let numbered = 0;

/** The member and their tag, as the trial guide's enrolment will write them: one transaction. */
async function insertHolder(q: Query, scenario: string, origin: "STAFF" | "SEEDED" = "STAFF"): Promise<string> {
  const id = randomUUID();
  numbered += 1;
  await q(
    `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName", "monthlyPremiumCents")
     VALUES ($1, $2, $3, $4, 15000)`,
    [id, TENANT_T.id, `DEMO-T${numbered}`, `DEMO Holder ${numbered}`],
  );
  await q(
    `INSERT INTO "TrialAccountHolder" ("id", "tenantId", "memberId", "scenario", "origin", "addedByUserId")
     VALUES (gen_random_uuid(), $1, $2, $3::"TrialScenario", $4::"TrialHolderOrigin", $5)`,
    [TENANT_T.id, id, scenario, origin, origin === "STAFF" ? USER_T.id : null],
  );
  return id;
}

/** A holder added by the trial's staff, through the application's own role. */
function staffAdds(scenario: string): Promise<string> {
  return asTenant(app, TENANT_T.id, (q) => insertHolder(q, scenario));
}

/** A holder seeded by the trial script, which connects as the operator. */
function scriptSeeds(scenario: string): Promise<string> {
  return asOperator(TENANT_T.id, (q) => insertHolder(q, scenario, "SEEDED"));
}

async function holders(scenario?: string): Promise<{ origin: string; scenario: string }[]> {
  return asTenant(app, TENANT_T.id, async (q) => {
    const { rows } = await q(
      `SELECT "origin"::text AS origin, "scenario"::text AS scenario FROM "TrialAccountHolder"
       WHERE $1::text IS NULL OR "scenario"::text = $1 ORDER BY "origin", "addedAt"`,
      [scenario ?? null],
    );
    return rows as { origin: string; scenario: string }[];
  });
}

/**
 * An account holder enrolled the way the book's enrol form does it: the
 * member, then the number if one was given, in one transaction.
 */
function officeEnrols(
  scenario: string | null,
  options: { fullName?: string; phone?: string; actor?: Actor } = {},
): Promise<{ id: string }> {
  numbered += 1;
  const n = numbered;
  return withActor(options.actor ?? ownerT, enrolPurpose, async (dal) => {
    const created = await dal.members.create({
      membershipNo: `DEMO-O${n}`,
      fullName: options.fullName ?? `Office Holder ${n}`,
      monthlyPremiumCents: 8_000,
      // As the form sends it: whatever was chosen, checked by the data layer.
      trialScenario: scenario as TrialScenarioName | null,
    });
    if (options.phone) {
      await dal.members.setMessageContact(created.id, { phone: options.phone, smsConsent: true, whatsappConsent: false });
    }
    return created;
  });
}

const FULL = (error: unknown) =>
  error instanceof TrialScenarioFullError &&
  error.message === "Your staff have added the two account holders this scenario takes.";

async function memberCount(tenantId: string): Promise<number> {
  return asTenant(app, tenantId, async (q) => Number((await q(`SELECT count(*)::int AS n FROM "Member"`)).rows[0].n));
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

describe("the cap of two staff-added account holders per scenario", () => {
  it("refuses the third in the database too, when the application is not asked", async () => {
    await staffAdds("MISSED_MAY_PHONE");
    await staffAdds("MISSED_MAY_PHONE");
    await assert.rejects(() => staffAdds("MISSED_MAY_PHONE"), STAFF_FULL);
    assert.deepEqual(
      (await holders("MISSED_MAY_PHONE")).map((h) => h.origin),
      ["STAFF", "STAFF"],
    );
  });

  it("lets two staff race for the last place and lets only one in", async () => {
    await staffAdds("BEHIND_EARLIER");
    const first = await app.connect();
    const second = await app.connect();
    try {
      for (const client of [first, second]) {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [TENANT_T.id]);
      }
      const q1: Query = (sql, params) => first.query(sql, params);
      const q2: Query = (sql, params) => second.query(sql, params);
      // The first takes the scenario's lock with its tag and holds it.
      await insertHolder(q1, "BEHIND_EARLIER");
      // The second counts only once the first has finished. Without the
      // lock it would count one, as the first did, and both would be in.
      const secondPid = Number((await second.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      const racing = insertHolder(q2, "BEHIND_EARLIER");
      const settled = racing.then(
        () => "in",
        (error: Error) => error.message,
      );
      // The first commits only once the second is seen waiting on the
      // scenario's advisory lock. A fixed pause would let a slow second
      // reach its count after the commit, see two, and be refused with or
      // without the lock, so the test would pass with the lock gone. With
      // the lock gone this wait is never met, and the test fails on it.
      const until = Date.now() + 10_000;
      for (;;) {
        const { rows } = await app.query(
          `SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1`,
          [secondPid],
        );
        if (rows[0]?.wait_event_type === "Lock" && rows[0]?.wait_event === "advisory") break;
        if (Date.now() > until) assert.fail("the second never waited on the scenario's lock");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await first.query("COMMIT");
      assert.match(await settled, STAFF_FULL);
      await second.query("ROLLBACK");
    } finally {
      first.release();
      second.release();
    }
    assert.equal((await holders("BEHIND_EARLIER")).length, 2);
  });

  it("keeps the two seeded holders beside the two staff ones", async () => {
    // The fixture's own holder is the first seeded one in PAID_UP.
    await scriptSeeds("PAID_UP");
    await staffAdds("PAID_UP");
    await staffAdds("PAID_UP");
    assert.deepEqual(
      (await holders("PAID_UP")).map((h) => h.origin),
      ["SEEDED", "SEEDED", "STAFF", "STAFF"],
    );
    await assert.rejects(() => staffAdds("PAID_UP"), STAFF_FULL);
    await assert.rejects(() => scriptSeeds("PAID_UP"), SEEDED_FULL);
  });

  it("counts the cap per scenario, so a full scenario does not stop another", async () => {
    await staffAdds("ASKED_TO_STOP");
    await staffAdds("ASKED_TO_STOP");
    await staffAdds("NOT_ON_COVER");
    await staffAdds("NOT_ON_COVER");
    assert.equal((await holders("ASKED_TO_STOP")).length, 2);
    assert.equal((await holders("NOT_ON_COVER")).length, 2);
  });

  it("a refused third holder leaves no member enrolled", async () => {
    await staffAdds("JOINED_THIS_MONTH");
    await staffAdds("JOINED_THIS_MONTH");
    const before = await memberCount(TENANT_T.id);
    await assert.rejects(() => staffAdds("JOINED_THIS_MONTH"), STAFF_FULL);
    assert.equal(await memberCount(TENANT_T.id), before);
  });
});

describe("a scenario belongs to a trial, and everyone in a trial has one", () => {
  it("refuses a scenario in a live parlour and in the demonstration parlour", async () => {
    const tag = (q: Query, origin: "STAFF" | "SEEDED") =>
      q(
        `INSERT INTO "TrialAccountHolder" ("id", "tenantId", "memberId", "scenario", "origin", "addedByUserId")
         VALUES (gen_random_uuid(), $1, $2, 'PAID_UP', $3::"TrialHolderOrigin", $4)`,
        [TENANT_A.id, MEMBER_A, origin, origin === "STAFF" ? USER_A.id : null],
      );
    await assert.rejects(() => asTenant(app, TENANT_A.id, (q) => tag(q, "STAFF")), TRIAL_ONLY);
    await assert.rejects(() => asOperator(TENANT_A.id, (q) => tag(q, "SEEDED")), TRIAL_ONLY);
    await setTenantKind(TENANT_A.id, "DEMO");
    try {
      await assert.rejects(() => asTenant(app, TENANT_A.id, (q) => tag(q, "STAFF")), TRIAL_ONLY);
      await assert.rejects(() => asOperator(TENANT_A.id, (q) => tag(q, "SEEDED")), TRIAL_ONLY);
    } finally {
      await setTenantKind(TENANT_A.id, "LIVE");
    }
  });

  it("refuses an account holder in a trial parlour who belongs to no scenario, at commit", async () => {
    const id = randomUUID();
    const client = await app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [TENANT_T.id]);
      // The insert itself is taken: the tag would come next, in the same
      // transaction, and only its end can say whether it did.
      await client.query(
        `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES ($1, $2, 'DEMO-X1', 'DEMO Nobody Tagged')`,
        [id, TENANT_T.id],
      );
      // Refused at COMMIT, which also proves the parlour is still readable
      // by then: app.tenant_id is transaction-local, and a deferred trigger
      // that could not see the parlour would take it for a live one.
      await assert.rejects(() => client.query("COMMIT"), NO_SCENARIO);
    } finally {
      client.release();
    }
    assert.equal(
      await asTenant(app, TENANT_T.id, async (q) => (await q(`SELECT 1 FROM "Member" WHERE "id" = $1`, [id])).rowCount),
      0,
    );
    // And as the operator too: the script is held to it as the office is.
    await assert.rejects(
      () =>
        asOperator(TENANT_T.id, (q) =>
          q(`INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES ($1, $2, 'DEMO-X2', 'DEMO Nobody Tagged')`, [
            randomUUID(),
            TENANT_T.id,
          ]),
        ),
      NO_SCENARIO,
    );
  });

  it("refuses an untagged account holder whose transaction ends naming another parlour or none", async () => {
    // The check at COMMIT reads the parlour under row-level security, and
    // app.tenant_id is the caller's to change after the INSERT. A trial it
    // could not see would be taken for a live parlour and nobody asked for
    // a tag.
    const before = await memberCount(TENANT_T.id);
    for (const [index, endsIn] of ["", TENANT_A.id, TENANT_B.id].entries()) {
      await assert.rejects(
        () =>
          asTenant(app, TENANT_T.id, async (q) => {
            await q(`INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES ($1, $2, $3, 'DEMO Nobody Tagged')`, [
              randomUUID(),
              TENANT_T.id,
              `DEMO-S${index}`,
            ]);
            await q("SELECT set_config('app.tenant_id', $1, true)", [endsIn]);
          }),
        SAME_PARLOUR,
      );
    }
    assert.equal(await memberCount(TENANT_T.id), before);
    // In a live parlour too: a parlour the check cannot see at COMMIT is
    // one it cannot know is not a trial. Nothing in the application changes
    // parlour inside a transaction, so no enrolment meets this.
    await assert.rejects(
      () =>
        asTenant(app, TENANT_A.id, async (q) => {
          await q(`INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES ($1, $2, 'A-0009', 'Sello Makgoba')`, [
            randomUUID(),
            TENANT_A.id,
          ]);
          await q("SELECT set_config('app.tenant_id', '', true)");
        }),
      SAME_PARLOUR,
    );
    assert.equal(await memberCount(TENANT_A.id), 1);
  });

  it("does not let an account holder's id move in a trial, so no scenario tag follows it onto somebody outside one", async () => {
    // The check at COMMIT knows a member by the id they were inserted with,
    // and a tag follows a moved id through its key's ON UPDATE CASCADE. So
    // an untagged member moved off their id, and a tagged one moved onto it,
    // would pass the check with nobody's place used, as often as anybody
    // liked.
    const outside = randomUUID();
    const before = await memberCount(TENANT_T.id);
    await assert.rejects(
      () =>
        asTenant(app, TENANT_T.id, async (q) => {
          await q(`INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES ($1, $2, 'DEMO-M1', 'DEMO Moved Along')`, [
            outside,
            TENANT_T.id,
          ]);
          await q(`UPDATE "Member" SET "id" = $1 WHERE "id" = $2`, [randomUUID(), outside]);
          await q(`UPDATE "Member" SET "id" = $1 WHERE "id" = $2`, [outside, MEMBER_T]);
        }),
      KEEPS_ITS_ID,
    );
    assert.equal(await memberCount(TENANT_T.id), before);
    const tagged = await asTenant(app, TENANT_T.id, async (q) => {
      const { rows } = await q(`SELECT "memberId" FROM "TrialAccountHolder"`);
      return rows.map((row) => row.memberId as string);
    });
    assert.deepEqual(tagged, [MEMBER_T]);
    // A tagged member's id does not move either, nor does the operator move it.
    await assert.rejects(
      () => asTenant(app, TENANT_T.id, (q) => q(`UPDATE "Member" SET "id" = $1 WHERE "id" = $2`, [randomUUID(), MEMBER_T])),
      KEEPS_ITS_ID,
    );
    await assert.rejects(
      () => asOperator(TENANT_T.id, (q) => q(`UPDATE "Member" SET "id" = $1 WHERE "id" = $2`, [randomUUID(), MEMBER_T])),
      KEEPS_ITS_ID,
    );
    // Naming the id without changing it is no move, and an ordinary update
    // of a trial member is untouched.
    await asTenant(app, TENANT_T.id, (q) =>
      q(`UPDATE "Member" SET "id" = "id", "fullName" = 'DEMO Test Holder' WHERE "id" = $1`, [MEMBER_T]),
    );
  });

  it("enrols a live member exactly as before", async () => {
    // The deferred trigger fires on every enrolment in every parlour. A
    // mistake in it would stop every live parlour enrolling, so this goes
    // through the data layer, as the book's form does, and commits.
    const member = await withActor(ownerA, { purpose: "enrol a member", route: "/book" }, async (dal) => {
      const created = await dal.members.create({
        membershipNo: "A-0002",
        fullName: "Lerato Mphahlele",
        monthlyPremiumCents: 8_000,
      });
      await dal.members.setMessageContact(created.id, {
        phone: "082 123 4567",
        smsConsent: true,
        whatsappConsent: false,
        callConsent: true,
      });
      return created;
    });
    const row = await asTenant(app, TENANT_A.id, async (q) => {
      const { rows } = await q(
        `SELECT "fullName", "membershipNo", "monthlyPremiumCents", "messagePhone", "callConsent" FROM "Member" WHERE "id" = $1`,
        [member.id],
      );
      return rows[0];
    });
    assert.deepEqual(row, {
      fullName: "Lerato Mphahlele",
      membershipNo: "A-0002",
      monthlyPremiumCents: 8_000,
      messagePhone: "+27821234567",
      callConsent: true,
    });
    // No tag was asked for and none was written.
    assert.equal(
      await asTenant(app, TENANT_A.id, async (q) => (await q(`SELECT 1 FROM "TrialAccountHolder"`)).rowCount),
      0,
    );
    // The same for a raw insert in the application's role, and in a
    // demonstration parlour.
    await asTenant(app, TENANT_A.id, (q) =>
      q(`INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES ($1, $2, 'A-0003', 'Sello Makgoba')`, [
        randomUUID(),
        TENANT_A.id,
      ]),
    );
    await setTenantKind(TENANT_A.id, "DEMO");
    try {
      await asTenant(app, TENANT_A.id, (q) =>
        q(`INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES ($1, $2, 'A-0004', 'Neo Sefara')`, [
          randomUUID(),
          TENANT_A.id,
        ]),
      );
    } finally {
      await setTenantKind(TENANT_A.id, "LIVE");
    }
    assert.equal(await memberCount(TENANT_A.id), 4);
  });
});

describe("who may write a scenario tag", () => {
  it("does not let staff mark an account holder as seeded", async () => {
    await assert.rejects(
      () => asTenant(app, TENANT_T.id, (q) => insertHolder(q, "ARRANGING_FUNERAL", "SEEDED")),
      ONLY_THE_SCRIPT,
    );
    // And the other way: the operator, as the trial script connects, does.
    await scriptSeeds("ARRANGING_FUNERAL");
    assert.deepEqual(
      (await holders("ARRANGING_FUNERAL")).map((h) => h.origin),
      ["SEEDED"],
    );
  });

  it("refuses a staff holder that names nobody as having added it", async () => {
    // A fresh member and their tag, with whoever the tag names.
    const tagged = (q: Query, origin: "STAFF" | "SEEDED", addedBy: string | null) => async () => {
      const id = randomUUID();
      await q(
        `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName") VALUES ($1, $2, $3, 'DEMO Nobody Added')`,
        [id, TENANT_T.id, `DEMO-W${origin}`],
      );
      await q(
        `INSERT INTO "TrialAccountHolder" ("id", "tenantId", "memberId", "scenario", "origin", "addedByUserId")
         VALUES (gen_random_uuid(), $1, $2, 'NOT_ON_COVER', $3::"TrialHolderOrigin", $4)`,
        [TENANT_T.id, id, origin, addedBy],
      );
    };
    const staffSayWho = (error: unknown) =>
      (error as { constraint?: string }).constraint === "TrialAccountHolder_staff_say_who";
    await assert.rejects(() => asTenant(app, TENANT_T.id, (q) => tagged(q, "STAFF", null)()), staffSayWho);
    // And a seeded one names nobody: nobody at the parlour added it.
    await assert.rejects(() => asOperator(TENANT_T.id, (q) => tagged(q, "SEEDED", USER_T.id)()), staffSayWho);
    assert.deepEqual(await holders("NOT_ON_COVER"), []);
  });

  it("does not let staff move or remove a scenario tag", async () => {
    const denied = (error: unknown) => (error as { code?: string }).code === "42501";
    await assert.rejects(
      () => asTenant(app, TENANT_T.id, (q) => q(`UPDATE "TrialAccountHolder" SET "scenario" = 'NOT_ON_COVER'`)),
      denied,
    );
    await assert.rejects(() => asTenant(app, TENANT_T.id, (q) => q(`DELETE FROM "TrialAccountHolder"`)), denied);
    assert.deepEqual(await holders(), [{ origin: "SEEDED", scenario: "PAID_UP" }]);
  });

  it("refuses a new account holder after the trial's end date", async () => {
    const yesterday = addParlourDays(parlourDayOf(new Date()), -1);
    await asOperator(TENANT_T.id, (q) => q(`UPDATE "Tenant" SET "trialEndsOn" = $1 WHERE "id" = $2`, [yesterday, TENANT_T.id]));
    await assert.rejects(() => staffAdds("PAID_UP"), ENDED);
    // The last day itself is still the trial's.
    const today = parlourDayOf(new Date());
    await asOperator(TENANT_T.id, (q) => q(`UPDATE "Tenant" SET "trialEndsOn" = $1 WHERE "id" = $2`, [today, TENANT_T.id]));
    await staffAdds("PAID_UP");
  });
});

describe("whose eyes a scenario tag is for", () => {
  it("gives the member's own sign-in nothing of the scenario table", async () => {
    await assert.rejects(
      () => asMember(app, TENANT_T.id, MEMBER_T, (q) => q(`SELECT * FROM "TrialAccountHolder"`)),
      (error: unknown) => (error as { code?: string }).code === "42501",
    );
  });

  it("shows tenant B none of a trial's scenario rows, and the trial none of tenant A's members", async () => {
    await staffAdds("OWN_COVER_CLAIM");
    const seenByB = await asTenant(app, TENANT_B.id, async (q) =>
      Number((await q(`SELECT count(*)::int AS n FROM "TrialAccountHolder" WHERE "tenantId" = $1`, [TENANT_T.id])).rows[0].n),
    );
    assert.equal(seenByB, 0);
    const seenByTrial = await asTenant(app, TENANT_T.id, async (q) =>
      (await q(`SELECT "id" FROM "Member" WHERE "id" = $1`, [MEMBER_A])).rowCount,
    );
    assert.equal(seenByTrial, 0);
    // A tag in the trial cannot name parlour A's member: the key names the
    // member together with the parlour.
    await assert.rejects(
      () =>
        asTenant(app, TENANT_T.id, (q) =>
          q(
            `INSERT INTO "TrialAccountHolder" ("id", "tenantId", "memberId", "scenario", "origin", "addedByUserId")
             VALUES (gen_random_uuid(), $1, $2, 'PAID_UP', 'STAFF', $3)`,
            [TENANT_T.id, MEMBER_A, USER_T.id],
          ),
        ),
      (error: unknown) => (error as { constraint?: string }).constraint === "TrialAccountHolder_tenantId_memberId_fkey",
    );
  });
});

describe("the office's own enrolment in a trial", () => {
  it("takes two staff-added account holders in a scenario and refuses the third", async () => {
    await officeEnrols("MISSED_MAY_PHONE");
    await officeEnrols("MISSED_MAY_PHONE");
    // In the office's words, before the database's: the count is asked
    // first, so nothing is written for the third.
    await assert.rejects(() => officeEnrols("MISSED_MAY_PHONE"), FULL);
    assert.deepEqual(
      (await holders("MISSED_MAY_PHONE")).map((h) => h.origin),
      ["STAFF", "STAFF"],
    );
    // The seeded examples are not counted against the staff's two.
    await officeEnrols("PAID_UP");
    await officeEnrols("PAID_UP");
    assert.deepEqual(
      (await holders("PAID_UP")).map((h) => h.origin),
      ["SEEDED", "STAFF", "STAFF"],
    );
  });

  it("counts the staff's own in each scenario for the enrol form, leaving the seeded examples and other parlours out", async () => {
    await scriptSeeds("PAID_UP");
    await officeEnrols("PAID_UP");
    await officeEnrols("PAID_UP");
    await officeEnrols("BEHIND_EARLIER");
    const added = await withActor(ownerT, enrolPurpose, (dal) => dal.trial.staffAdded());
    assert.deepEqual(added, { PAID_UP: 2, BEHIND_EARLIER: 1 });
    // The form draws the full one as full, and cannot send it.
    const paidUp = scenarioChoices(added).find((choice) => choice.value === "PAID_UP");
    assert.deepEqual(paidUp, { value: "PAID_UP", label: "Paid up and paying: 2 of 2 added", disabled: true });
    // A live parlour has no scenarios, and sees none of the trial's.
    assert.deepEqual(await withActor(ownerA, enrolPurpose, (dal) => dal.trial.staffAdded()), {});
  });

  it("adding a holder writes the member, the tag and a CREATE audit row for each", async () => {
    const created = await officeEnrols("NOT_ON_COVER", { fullName: "Thabo Nkosi" });
    const written = await asTenant(app, TENANT_T.id, async (q) => {
      const member = (await q(`SELECT "fullName", "membershipNo" FROM "Member" WHERE "id" = $1`, [created.id])).rows[0];
      const tag = (
        await q(
          `SELECT "id", "scenario"::text AS scenario, "origin"::text AS origin, "addedByUserId" FROM "TrialAccountHolder" WHERE "memberId" = $1`,
          [created.id],
        )
      ).rows;
      const trail = (
        await q(
          `SELECT "entity", "entityId", "actorId", "purpose", "meta" FROM "AuditLog"
           WHERE "action" = 'CREATE' AND "entity" IN ('Member', 'TrialAccountHolder') ORDER BY "entity"`,
        )
      ).rows;
      return { member, tag, trail };
    });
    assert.deepEqual(written.member, { fullName: "DEMO Thabo Nkosi", membershipNo: `DEMO-O${numbered}` });
    assert.equal(written.tag.length, 1);
    assert.deepEqual(
      { scenario: written.tag[0].scenario, origin: written.tag[0].origin, addedByUserId: written.tag[0].addedByUserId },
      { scenario: "NOT_ON_COVER", origin: "STAFF", addedByUserId: USER_T.id },
    );
    // One row for the member and one for the tag, each naming who did it
    // and why. The scenario is in the trail; the name is not.
    assert.deepEqual(written.trail, [
      {
        entity: "Member",
        entityId: created.id,
        actorId: USER_T.id,
        purpose: enrolPurpose.purpose,
        meta: { trialScenario: "NOT_ON_COVER" },
      },
      {
        entity: "TrialAccountHolder",
        entityId: written.tag[0].id,
        actorId: USER_T.id,
        purpose: enrolPurpose.purpose,
        meta: { scenario: "NOT_ON_COVER" },
      },
    ]);
  });

  it("a refused third holder, or a number outside the made-up block, leaves nobody enrolled by the office", async () => {
    await officeEnrols("JOINED_THIS_MONTH");
    await officeEnrols("JOINED_THIS_MONTH");
    const before = await memberCount(TENANT_T.id);
    await assert.rejects(() => officeEnrols("JOINED_THIS_MONTH"), FULL);
    assert.equal(await memberCount(TENANT_T.id), before);
    // The number goes in the enrolment's own transaction, so a refused one
    // takes the member and the tag back out with it.
    await assert.rejects(
      () => officeEnrols("ASKED_TO_STOP", { phone: "082 123 4567" }),
      (error: unknown) => error instanceof TrialPhoneRefusal && error.message === TRIAL_PHONE_REFUSAL,
    );
    assert.equal(await memberCount(TENANT_T.id), before);
    assert.deepEqual(await holders("ASKED_TO_STOP"), []);
    const kept = await officeEnrols("ASKED_TO_STOP", { phone: "082 000 0909" });
    const phone = await asTenant(app, TENANT_T.id, async (q) =>
      (await q(`SELECT "messagePhone" FROM "Member" WHERE "id" = $1`, [kept.id])).rows[0].messagePhone,
    );
    assert.equal(phone, "+27820000909");
  });

  it("asks for a scenario in a trial, and refuses one in a live parlour and in the demonstration parlour", async () => {
    const before = await memberCount(TENANT_T.id);
    for (const missing of [null, "", "paid_up", "PAID UP", "Paid up and paying"]) {
      await assert.rejects(
        () => officeEnrols(missing),
        (error: unknown) => error instanceof Error && error.message === SCENARIO_REQUIRED,
        String(missing),
      );
    }
    assert.equal(await memberCount(TENANT_T.id), before);

    const trialOnly = (error: unknown) => error instanceof Error && error.message === SCENARIO_TRIAL_ONLY;
    await assert.rejects(() => officeEnrols("PAID_UP", { actor: ownerA, fullName: "Lerato Mphahlele" }), trialOnly);
    await setTenantKind(TENANT_A.id, "DEMO");
    try {
      await assert.rejects(() => officeEnrols("PAID_UP", { actor: ownerA, fullName: "Lerato Mphahlele" }), trialOnly);
    } finally {
      await setTenantKind(TENANT_A.id, "LIVE");
    }
    assert.equal(await memberCount(TENANT_A.id), 1);
  });

  it("refuses a new account holder through the office after the trial's end date, and says which day it ended", async () => {
    const yesterday = addParlourDays(parlourDayOf(new Date()), -1);
    await asOperator(TENANT_T.id, (q) => q(`UPDATE "Tenant" SET "trialEndsOn" = $1 WHERE "id" = $2`, [yesterday, TENANT_T.id]));
    await assert.rejects(
      () => officeEnrols("PAID_UP"),
      (error: unknown) =>
        error instanceof TrialEndedError &&
        error.message === `This trial ended on ${dayWords(yesterday)}. It takes no new account holders.`,
    );
    // The last day is still the trial's, as it is to the database.
    const today = parlourDayOf(new Date());
    await asOperator(TENANT_T.id, (q) => q(`UPDATE "Tenant" SET "trialEndsOn" = $1 WHERE "id" = $2`, [today, TENANT_T.id]));
    await officeEnrols("PAID_UP");
  });

  it("tells the one left out of a race for the last place, through the office, that the scenario is full", async () => {
    await staffAdds("OWN_COVER_CLAIM");
    const before = await memberCount(TENANT_T.id);
    const first = await app.connect();
    try {
      await first.query("BEGIN");
      await first.query("SELECT set_config('app.tenant_id', $1, true)", [TENANT_T.id]);
      // The first takes the last place and holds the scenario's lock.
      await insertHolder((sql, params) => first.query(sql, params), "OWN_COVER_CLAIM");
      // The office counts one, as the first has not committed, so its own
      // check lets it through to the database, which waits on the lock.
      const settled = officeEnrols("OWN_COVER_CLAIM").then(
        () => null,
        (error: unknown) => error,
      );
      const until = Date.now() + 10_000;
      for (;;) {
        const { rows } = await app.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`,
        );
        if (rows[0].n > 0) break;
        if (Date.now() > until) assert.fail("the office's enrolment never waited on the scenario's lock");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await first.query("COMMIT");
      // The database's refusal, said in the office's words.
      assert.ok(FULL(await settled), "the one left out was not told the scenario is full");
    } finally {
      first.release();
    }
    assert.equal((await holders("OWN_COVER_CLAIM")).length, 2);
    // The first's member is in; the office's is not.
    assert.equal(await memberCount(TENANT_T.id), before + 1);
  });
});
