/**
 * Plans and the office's calls to members, refused by the database itself
 * (migration 20261008150000). Every test here is a write the application is
 * not supposed to make, made anyway, and the trigger, constraint or missing
 * grant that stops it.
 *
 *   npx tsx --test src/lib/db/plans-and-calls.test.ts
 *
 * Raw SQL as app_user, the way a slip in src/lib/db/dal/ would reach the database,
 * and as the operator where the rule binds the operator too. Each refused
 * write breaks one rule and no other, so a test cannot pass on the wrong
 * refusal: the members below are on cover, have a number and agreed to be
 * phoned unless a test says otherwise.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import {
  TENANT_A,
  USER_A,
  DRIVER_A,
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
  type Query,
} from "./test-support";

/** Raised for a missing privilege. */
const INSUFFICIENT_PRIVILEGE = "42501";
/** Raised by a CHECK constraint, and by the guards, which raise it on purpose. */
const CHECK_VIOLATION = "23514";
/** Raised by a unique index. */
const UNIQUE_VIOLATION = "23505";

const FROZEN = /A plan's terms are never changed\. New terms are a new plan\./;
const STAYS_RETIRED = /A retired plan stays retired\./;
const BORN_RETIRED = /A plan is offered when it is saved, and retired later, once\./;
const STILL_OFFERED = /A member is put only on a plan the parlour still offers\./;
const NO_PERMISSION = /A call is logged only to a number the member agreed to be phoned on\./;
const HELD = /This family is held for a person\. Nobody phones them about premiums now\./;

let app: Pool;

before(async () => {
  app = appPool();
  await seedTwoTenants();
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await app.end();
});

/** As the office: app_user in parlour A. */
function asOffice<T>(fn: (q: Query) => Promise<T>): Promise<T> {
  return asTenant(app, TENANT_A.id, fn);
}

async function refused(run: Promise<unknown>, code: string, sentence?: RegExp): Promise<void> {
  await assert.rejects(run, (error: { code?: string; message: string }) => {
    assert.equal(error.code, code, error.message);
    if (sentence) assert.match(error.message, sentence);
    return true;
  });
}

type MemberOptions = {
  phone?: string | null;
  callConsent?: boolean;
  smsConsent?: boolean;
  premiumCents?: number;
  planId?: string | null;
};

/**
 * A member of parlour A, written by the operator. On cover, with a number,
 * and agreed to be phoned and messaged by SMS, unless `opts` says otherwise.
 * Consent was recorded long ago by the owner, so a test can see it change.
 */
async function addMember(opts: MemberOptions = {}): Promise<string> {
  const phone = opts.phone === undefined ? "082 000 0001" : opts.phone;
  return asOperator(TENANT_A.id, async (q) => {
    const { rows } = await q(
      `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName", "monthlyPremiumCents", "messagePhone",
                             "callConsent", "smsConsent", "messageConsentAt", "messageConsentByUserId", "planId")
       VALUES (gen_random_uuid(), $1, 'T-' || left(gen_random_uuid()::text, 8), 'Lerato Phiri', $2, $3, $4, $5,
               CASE WHEN $3::text IS NULL THEN NULL ELSE app_now_utc() - interval '400 days' END,
               CASE WHEN $3::text IS NULL THEN NULL ELSE $6::uuid END, $7)
       RETURNING "id"`,
      [
        TENANT_A.id,
        opts.premiumCents ?? 15_000,
        phone,
        opts.callConsent ?? phone !== null,
        opts.smsConsent ?? phone !== null,
        USER_A.id,
        opts.planId ?? null,
      ],
    );
    return rows[0].id as string;
  });
}

let planCount = 0;

/** A plan saved by the office. A fresh name each time unless one is given. */
async function addPlan(name = `Plan ${++planCount}`): Promise<string> {
  return asOffice(async (q) => {
    const { rows } = await q(
      `INSERT INTO "Plan" ("id", "tenantId", "name", "tier", "monthlyPremiumCents", "coverAmountCents", "benefits", "createdByUserId")
       VALUES (gen_random_uuid(), $1, $2, 'SILVER', 15000, 1000000, ARRAY['Standard coffin', 'Hearse to the graveside'], $3)
       RETURNING "id"`,
      [TENANT_A.id, name, USER_A.id],
    );
    return rows[0].id as string;
  });
}

function retire(planId: string): Promise<unknown> {
  return asOffice((q) =>
    q(`UPDATE "Plan" SET "retiredAt" = app_now_utc(), "retiredByUserId" = $2 WHERE "id" = $1`, [planId, USER_A.id]),
  );
}

/** A call logged by the office, as the follow-up page would log it. */
function logCall(
  memberId: string,
  outcome = "NO_ANSWER",
  opts: { note?: string | null; by?: string; q?: Query } = {},
): Promise<string> {
  const insert = async (q: Query) => {
    const { rows } = await q(
      `INSERT INTO "MemberCall" ("id", "tenantId", "memberId", "calledByUserId", "outcome", "note")
       VALUES (gen_random_uuid(), $1, $2, $3, $4::"CallOutcome", $5) RETURNING "id"`,
      [TENANT_A.id, memberId, opts.by ?? USER_A.id, outcome, opts.note ?? null],
    );
    return rows[0].id as string;
  };
  return opts.q ? insert(opts.q) : asOffice(insert);
}

describe("a plan's terms", () => {
  it("a plan's name, tier, premium, cover amount and benefits are never changed once it is saved", async () => {
    const planId = await addPlan();
    for (const change of [
      `"name" = 'Silver Plus'`,
      `"tier" = 'GOLD'`,
      `"monthlyPremiumCents" = 14000`,
      `"coverAmountCents" = 500000`,
      `"coverAmountCents" = NULL`,
      `"benefits" = ARRAY['Standard coffin']`,
      `"createdAt" = "createdAt" - interval '1 day'`,
    ]) {
      await refused(
        asOffice((q) => q(`UPDATE "Plan" SET ${change} WHERE "id" = $1`, [planId])),
        CHECK_VIOLATION,
        FROZEN,
      );
    }
  });

  it("the operator is held to a plan's terms too", async () => {
    const planId = await addPlan();
    await refused(
      asOperator(TENANT_A.id, (q) => q(`UPDATE "Plan" SET "monthlyPremiumCents" = 1 WHERE "id" = $1`, [planId])),
      CHECK_VIOLATION,
      FROZEN,
    );
  });

  it("a plan is retired once, at the database's own time, and then stays retired", async () => {
    const planId = await addPlan();
    // Backdated on purpose: the guard writes the database's own time over it.
    await asOffice((q) =>
      q(`UPDATE "Plan" SET "retiredAt" = '2020-01-01', "retiredByUserId" = $2 WHERE "id" = $1`, [planId, USER_A.id]),
    );
    const retired = await asOffice(async (q) =>
      (
        await q(
          `SELECT "retiredAt" >= app_now_utc() - interval '1 minute' AS "now", "retiredByUserId" FROM "Plan" WHERE "id" = $1`,
          [planId],
        )
      ).rows[0],
    );
    assert.deepEqual(retired, { now: true, retiredByUserId: USER_A.id });

    for (const change of [`"retiredAt" = NULL, "retiredByUserId" = NULL`, `"retiredAt" = app_now_utc()`, `"retiredByUserId" = '${DRIVER_A.id}'`]) {
      await refused(
        asOffice((q) => q(`UPDATE "Plan" SET ${change} WHERE "id" = $1`, [planId])),
        CHECK_VIOLATION,
        STAYS_RETIRED,
      );
    }
  });

  it("a plan is never saved already retired, so no retirement is on the record that the database did not stamp", async () => {
    for (const [columns, values] of [
      [`"retiredAt"`, `'2001-02-01'`],
      [`"retiredAt", "retiredByUserId"`, `'2001-02-01', '${USER_A.id}'`],
    ]) {
      await refused(
        asOffice((q) =>
          q(
            `INSERT INTO "Plan" ("id", "tenantId", "name", "tier", "monthlyPremiumCents", ${columns})
             VALUES (gen_random_uuid(), $1, $2, 'GOLD', 22000, ${values})`,
            [TENANT_A.id, `Born retired ${++planCount}`],
          ),
        ),
        CHECK_VIOLATION,
        BORN_RETIRED,
      );
    }
  });

  it("who retired a plan is recorded only for a plan that was retired", async () => {
    const planId = await addPlan();
    await refused(
      asOffice((q) => q(`UPDATE "Plan" SET "retiredByUserId" = $2 WHERE "id" = $1`, [planId, USER_A.id])),
      CHECK_VIOLATION,
      /Plan_retired_by_only_when_retired/,
    );
  });

  it("the application cannot delete a plan, offered or retired", async () => {
    const offered = await addPlan();
    const retired = await addPlan();
    await retire(retired);
    for (const planId of [offered, retired]) {
      await refused(
        asOffice((q) => q(`DELETE FROM "Plan" WHERE "id" = $1`, [planId])),
        INSUFFICIENT_PRIVILEGE,
      );
    }
  });

  it("two plans on offer cannot share a name, and a retired plan's name is free for its new terms", async () => {
    const old = await addPlan("Gold Cover");
    // Case and the spaces around it do not make it another name.
    await refused(addPlan("  gold cover "), UNIQUE_VIOLATION);
    await retire(old);
    assert.ok(await addPlan("Gold Cover"));
  });

  it("a plan's name, premium, cover amount and benefit lines are held to what a member's phone can show", async () => {
    const plan = (name: string, premium: number, cover: number | null, benefits: string[]) =>
      asOffice((q) =>
        q(
          `INSERT INTO "Plan" ("id", "tenantId", "name", "tier", "monthlyPremiumCents", "coverAmountCents", "benefits")
           VALUES (gen_random_uuid(), $1, $2, 'BRONZE', $3, $4, $5::text[])`,
          [TENANT_A.id, name, premium, cover, benefits],
        ),
      );
    const fine = ["Standard coffin"];
    for (const [why, run] of [
      ["a blank name", () => plan("   ", 8000, null, fine)],
      ["a name over 60 characters", () => plan("N".repeat(61), 8000, null, fine)],
      ["no premium", () => plan("Nothing", 0, null, fine)],
      ["a cover amount of nothing", () => plan("No cover", 8000, 0, fine)],
      ["a blank benefit line", () => plan("Blank line", 8000, null, ["Standard coffin", "  "])],
      ["a benefit line over 120 characters", () => plan("Long line", 8000, null, ["B".repeat(121)])],
      ["two lines in one", () => plan("Two in one", 8000, null, ["Standard coffin\nTent and 50 chairs"])],
      ["more than 20 benefit lines", () => plan("Too many", 8000, null, Array.from({ length: 21 }, (_, i) => `Line ${i}`))],
    ] as const) {
      await assert.rejects(run(), (error: { code?: string }) => {
        assert.equal(error.code, CHECK_VIOLATION, `${why} was saved`);
        return true;
      });
    }
    // The limits themselves are allowed.
    await plan("N".repeat(60), 8000, 500000, Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(120, "x")));
  });
});

describe("the plan a member is on", () => {
  it("a member is put only on a plan the parlour still offers", async () => {
    const planId = await addPlan();
    await retire(planId);
    const memberId = await addMember();
    await refused(
      asOffice((q) => q(`UPDATE "Member" SET "planId" = $2 WHERE "id" = $1`, [memberId, planId])),
      CHECK_VIOLATION,
      STILL_OFFERED,
    );
    // Enrolled straight onto it, by the operator: refused the same.
    await refused(addMember({ planId }), CHECK_VIOLATION, STILL_OFFERED);
  });

  it("a member on a plan that is then retired keeps it, and the rest of their record can still change", async () => {
    const planId = await addPlan();
    const memberId = await addMember({ planId });
    await retire(planId);

    const after = await asOffice(async (q) => {
      await q(`UPDATE "Member" SET "fullName" = 'Lerato Phiri-Mokoena' WHERE "id" = $1`, [memberId]);
      // Naming the plan they are already on is not putting them on it.
      await q(`UPDATE "Member" SET "planId" = $2 WHERE "id" = $1`, [memberId, planId]);
      return (await q(`SELECT "planId" FROM "Member" WHERE "id" = $1`, [memberId])).rows[0].planId;
    });
    assert.equal(after, planId);

    // Taken off it, they cannot be put back on.
    await asOffice((q) => q(`UPDATE "Member" SET "planId" = NULL WHERE "id" = $1`, [memberId]));
    await refused(
      asOffice((q) => q(`UPDATE "Member" SET "planId" = $2 WHERE "id" = $1`, [memberId, planId])),
      CHECK_VIOLATION,
      STILL_OFFERED,
    );
  });
});

describe("logging a call to a member", () => {
  it("a call is logged only to a member who agreed to be phoned", async () => {
    // A number, and permission for SMS, which is not permission to phone.
    const memberId = await addMember({ callConsent: false, smsConsent: true });
    await refused(logCall(memberId), CHECK_VIOLATION, NO_PERMISSION);
  });

  it("agreeing to be phoned needs a number to be phoned on", async () => {
    const noNumber = await addMember({ phone: null });
    await refused(
      asOffice((q) => q(`UPDATE "Member" SET "callConsent" = true WHERE "id" = $1`, [noNumber])),
      CHECK_VIOLATION,
      /Member_consent_needs_a_number/,
    );
    // Nor can the number be taken away while the permission stands.
    const callable = await addMember({ smsConsent: false });
    await refused(
      asOffice((q) => q(`UPDATE "Member" SET "messagePhone" = NULL WHERE "id" = $1`, [callable])),
      CHECK_VIOLATION,
      /Member_consent_needs_a_number/,
    );
  });

  it("a family held for a person is never logged as phoned about premiums", async () => {
    const tenDaysAgo = `app_now_utc() - interval '10 days'`;
    const histories: [string, string][] = [
      ["who asked for messages to stop", `UPDATE "Member" SET "messagesStoppedAt" = app_now_utc() WHERE "id" = $2 AND "tenantId" = $1`],
      [
        "with a funeral case open",
        `INSERT INTO "Case" ("id", "tenantId", "reference", "status", "memberId")
         VALUES (gen_random_uuid(), $1, 'P-' || left(gen_random_uuid()::text, 8), 'OPEN', $2)`,
      ],
      [
        "with a claim open",
        `INSERT INTO "Claim" ("id", "tenantId", "memberId", "openedAt", "slaDueAt", "status")
         VALUES (gen_random_uuid(), $1, $2, app_now_utc() - interval '90 days', app_now_utc(), 'OPEN')`,
      ],
      [
        "whose claim was decided ten days ago",
        `INSERT INTO "Claim" ("id", "tenantId", "memberId", "openedAt", "slaDueAt", "status", "decidedAt", "decidedByUserId", "basis")
         VALUES (gen_random_uuid(), $1, $2, ${tenDaysAgo}, ${tenDaysAgo} + interval '7 days', 'APPROVED',
                 ${tenDaysAgo} + interval '1 day', '${USER_A.id}', 'Decided for a test.')`,
      ],
    ];
    // Otherwise every refusal below could be the permission's, not the hold's.
    assert.ok(await logCall(await addMember()));
    for (const [family, sql] of histories) {
      const memberId = await addMember();
      await asOperator(TENANT_A.id, (q) => q(sql, [TENANT_A.id, memberId]));
      await assert.rejects(logCall(memberId), (error: { code?: string; message: string }) => {
        assert.equal(error.code, CHECK_VIOLATION, `a family ${family} was logged as phoned`);
        assert.match(error.message, HELD);
        return true;
      });
    }
  });

  it("a member arranging a funeral as the informant a person linked to them is never logged as phoned about premiums", async () => {
    // The funeral is on nobody's cover of theirs: the case names no member.
    const arrange = (linked: boolean) => `
      WITH kase AS (
        INSERT INTO "Case" ("id", "tenantId", "reference", "status")
        VALUES (gen_random_uuid(), $1, 'P-' || left(gen_random_uuid()::text, 8), 'OPEN')
        RETURNING "id")
      INSERT INTO "Informant" ("id", "tenantId", "caseId", "fullName", "phone", "contactConsent", "memberId")
      SELECT gen_random_uuid(), $1, kase."id", m."fullName", m."messagePhone", true, ${linked ? `m."id"` : "NULL"}
        FROM kase, "Member" m
       WHERE m."id" = $2`;

    // An informant with the member's name and number, whom nobody linked,
    // holds nobody: the database matches nothing by either.
    const unlinked = await addMember();
    await asOperator(TENANT_A.id, (q) => q(arrange(false), [TENANT_A.id, unlinked]));
    assert.ok(await logCall(unlinked));

    const linked = await addMember();
    await asOperator(TENANT_A.id, (q) => q(arrange(true), [TENANT_A.id, linked]));
    await refused(logCall(linked), CHECK_VIOLATION, HELD);

    // Taking the link off releases them.
    await asOffice((q) => q(`UPDATE "Informant" SET "memberId" = NULL WHERE "memberId" = $1`, [linked]));
    assert.ok(await logCall(linked));
  });

  it("a call's time is the database's own, and the application never changes or removes a call", async () => {
    const memberId = await addMember();
    const callId = await asOffice(async (q) => {
      const { rows } = await q(
        `INSERT INTO "MemberCall" ("id", "tenantId", "memberId", "calledByUserId", "outcome", "calledAt", "createdAt")
         VALUES (gen_random_uuid(), $1, $2, $3, 'REACHED', '2020-01-01', '2020-01-01') RETURNING "id"`,
        [TENANT_A.id, memberId, USER_A.id],
      );
      return rows[0].id as string;
    });
    const when = await asOffice(async (q) =>
      (
        await q(
          `SELECT "calledAt" >= app_now_utc() - interval '1 minute' AS "now", "createdAt" = "calledAt" AS "same"
             FROM "MemberCall" WHERE "id" = $1`,
          [callId],
        )
      ).rows[0],
    );
    assert.deepEqual(when, { now: true, same: true });

    // Every column, not only the outcome: a grant on one of them alone is
    // enough to change what a call says.
    for (const change of [
      `"outcome" = 'NO_ANSWER'`,
      `"note" = 'Promised to pay'`,
      `"calledAt" = '2020-01-01'`,
      `"calledByUserId" = '${DRIVER_A.id}'`,
    ]) {
      await refused(
        asOffice((q) => q(`UPDATE "MemberCall" SET ${change} WHERE "id" = $1`, [callId])),
        INSUFFICIENT_PRIVILEGE,
      );
    }
    await refused(asOffice((q) => q(`DELETE FROM "MemberCall" WHERE "id" = $1`, [callId])), INSUFFICIENT_PRIVILEGE);
  });

  it("asked not to be called ends the permission to phone in the same transaction, and leaves SMS alone", async () => {
    const memberId = await addMember();
    const inside = await asOffice(async (q) => {
      await logCall(memberId, "ASKED_NOT_TO_BE_CALLED", { by: DRIVER_A.id, q });
      return (await q(`SELECT "callConsent" FROM "Member" WHERE "id" = $1`, [memberId])).rows[0].callConsent;
    });
    assert.equal(inside, false, "the call was logged and the member could still be phoned");

    const member = await asOffice(async (q) =>
      (
        await q(
          `SELECT "callConsent", "smsConsent", "messageConsentByUserId",
                  "messageConsentAt" >= app_now_utc() - interval '1 minute' AS "recordedNow"
             FROM "Member" WHERE "id" = $1`,
          [memberId],
        )
      ).rows[0],
    );
    assert.deepEqual(member, {
      callConsent: false,
      smsConsent: true,
      messageConsentByUserId: DRIVER_A.id,
      recordedNow: true,
    });
    await refused(logCall(memberId), CHECK_VIOLATION, NO_PERMISSION);
  });

  it("a call that is not saved leaves the permission to phone as it was", async () => {
    const memberId = await addMember();
    await assert.rejects(
      asOffice(async (q) => {
        await logCall(memberId, "ASKED_NOT_TO_BE_CALLED", { q });
        throw new Error("the office's request failed after the call was written");
      }),
      /failed after the call was written/,
    );
    const left = await asOffice(async (q) => ({
      callConsent: (await q(`SELECT "callConsent" FROM "Member" WHERE "id" = $1`, [memberId])).rows[0].callConsent,
      calls: (await q(`SELECT count(*)::int AS n FROM "MemberCall" WHERE "memberId" = $1`, [memberId])).rows[0].n,
    }));
    assert.deepEqual(left, { callConsent: true, calls: 0 });
  });

  it("a wrong number ends every permission on that number, so no call, SMS or WhatsApp reaches the stranger who has it", async () => {
    const memberId = await addMember();
    await asOperator(TENANT_A.id, (q) => q(`UPDATE "Member" SET "whatsappConsent" = true WHERE "id" = $1`, [memberId]));
    await logCall(memberId, "WRONG_NUMBER", { by: DRIVER_A.id });
    const member = await asOffice(async (q) =>
      (
        await q(
          `SELECT "callConsent", "smsConsent", "whatsappConsent", "messageConsentByUserId" FROM "Member" WHERE "id" = $1`,
          [memberId],
        )
      ).rows[0],
    );
    assert.deepEqual(member, {
      callConsent: false,
      smsConsent: false,
      whatsappConsent: false,
      messageConsentByUserId: DRIVER_A.id,
    });
    await refused(logCall(memberId), CHECK_VIOLATION, NO_PERMISSION);
  });

  it("no answer and reached leave the permission to phone as it was", async () => {
    const memberId = await addMember();
    for (const outcome of ["NO_ANSWER", "REACHED"]) await logCall(memberId, outcome);
    const consent = await asOffice(async (q) =>
      (await q(`SELECT "callConsent" FROM "Member" WHERE "id" = $1`, [memberId])).rows[0].callConsent,
    );
    assert.equal(consent, true);
  });

  it("a call's note is one line of something, at most 200 characters, or none", async () => {
    const memberId = await addMember();
    for (const note of ["   ", "N".repeat(201)]) {
      await refused(logCall(memberId, "REACHED", { note }), CHECK_VIOLATION, /MemberCall_note_bounded/);
    }
    assert.ok(await logCall(memberId, "REACHED", { note: "N".repeat(200) }));
    assert.ok(await logCall(memberId, "REACHED", { note: null }));
  });
});
