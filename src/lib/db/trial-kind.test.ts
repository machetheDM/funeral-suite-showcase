/**
 * A trial parlour is its own kind (migration 20261010120100): it stays a
 * trial, says so in its name, slug and letterhead, ends on a date, and
 * inherits every guard that keeps the showcase from sending a live message
 * or dialling a number.
 *
 *   npx tsx --test src/lib/db/trial-kind.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { previousPremiumPeriod } from "@/lib/book-position";
import { liveTenants } from "@/lib/demo/tenant";
import { callNumber } from "@/lib/follow-up";
import { followUpNotLiveNote, notLiveKind } from "@/lib/not-live-words";
import { parlourDayOf } from "@/lib/parlour-time";
import {
  MEMBER_A,
  MEMBER_B,
  MEMBER_T,
  TENANT_A,
  TENANT_B,
  TENANT_T,
  TRIAL_TEST_IDS,
  USER_A,
  USER_B,
  USER_T,
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTrialFixture,
  seedTwoTenants,
  setMessageMode,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const ownerT: Actor = { userId: USER_T.id, tenantId: TENANT_T.id, email: USER_T.email, role: "OWNER" };

const purpose = { purpose: "test what a trial parlour is", route: "/trial" };

const STAYS_A_TRIAL =
  /A trial parlour stays a trial, and no parlour becomes one\. A parlour that signs is given a new live parlour\./;

const CURRENT = parlourDayOf(new Date()).slice(0, 7);
const PREVIOUS = previousPremiumPeriod(CURRENT) as string;
const TWO_BACK = previousPremiumPeriod(PREVIOUS) as string;

let app: Pool;

/** A pg error carrying the named constraint. */
function violates(constraint: string) {
  return (error: unknown) => (error as { constraint?: string }).constraint === constraint;
}

async function kindOf(tenantId: string): Promise<string | undefined> {
  return asOperator(tenantId, async (q) => {
    const { rows } = await q(`SELECT "kind"::text AS kind FROM "Tenant" WHERE "id" = $1`, [tenantId]);
    return rows[0]?.kind as string | undefined;
  });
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

describe("a trial stays a trial", () => {
  it("refuses to turn a trial parlour into a live one", async () => {
    for (const kind of ["LIVE", "DEMO"]) {
      await assert.rejects(
        () =>
          asOperator(TENANT_T.id, (q) =>
            q(`UPDATE "Tenant" SET "kind" = $1::"TenantKind", "trialEndsOn" = NULL WHERE "id" = $2`, [kind, TENANT_T.id]),
          ),
        STAYS_A_TRIAL,
      );
    }
    assert.equal(await kindOf(TENANT_T.id), "TRIAL");
  });

  it("refuses to turn a live parlour into a trial", async () => {
    await assert.rejects(
      () =>
        asOperator(TENANT_A.id, (q) =>
          q(
            `UPDATE "Tenant" SET "kind" = 'TRIAL', "trialEndsOn" = '2099-12-31',
                                 "name" = 'Test Parlour A (TRIAL)', "slug" = 'trial-parlour-a'
             WHERE "id" = $1`,
            [TENANT_A.id],
          ),
        ),
      STAYS_A_TRIAL,
    );
    assert.equal(await kindOf(TENANT_A.id), "LIVE");
  });

  it("refuses to turn the demonstration parlour into a trial", async () => {
    await setTenantKind(TENANT_A.id, "DEMO");
    await assert.rejects(
      () =>
        asOperator(TENANT_A.id, (q) =>
          q(
            `UPDATE "Tenant" SET "kind" = 'TRIAL', "trialEndsOn" = '2099-12-31',
                                 "name" = 'Test Parlour A (TRIAL)', "slug" = 'trial-parlour-a'
             WHERE "id" = $1`,
            [TENANT_A.id],
          ),
        ),
      STAYS_A_TRIAL,
    );
    assert.equal(await kindOf(TENANT_A.id), "DEMO");
  });

  it("still lets a test flip a live parlour to demo and back", async () => {
    await setTenantKind(TENANT_A.id, "DEMO");
    assert.equal(await kindOf(TENANT_A.id), "DEMO");
    await setTenantKind(TENANT_A.id, "LIVE");
    assert.equal(await kindOf(TENANT_A.id), "LIVE");
  });

  it("refuses a trial parlour without an end date, without (TRIAL) at the end of its name, or with a slug that does not start with trial-", async () => {
    const id = TRIAL_TEST_IDS[0];
    // A slug of the test's own. trial-kgoshi is the example the owner is
    // given for trying a trial on the local database, which is this one;
    // used here too, a local trial made from the example stopped npm test
    // at Tenant_slug_key.
    const insert = (name: string, slug: string, endsOn: string | null) =>
      asOperator(id, (q) =>
        q(`INSERT INTO "Tenant" ("id", "name", "slug", "kind", "trialEndsOn") VALUES ($1, $2, $3, 'TRIAL', $4)`, [
          id,
          name,
          slug,
          endsOn,
        ]),
      );
    await assert.rejects(() => insert("Kgoshi Funeral Services (TRIAL)", "trial-kind-test", null), violates("Tenant_trial_has_an_end"));
    await assert.rejects(() => insert("Kgoshi Funeral Services", "trial-kind-test", "2099-12-31"), violates("Tenant_trial_says_so"));
    await assert.rejects(() => insert("Kgoshi Funeral Services (TRIAL)", "kgoshi", "2099-12-31"), violates("Tenant_trial_says_so"));
    // And an end date says nothing on a parlour that is not a trial.
    await assert.rejects(
      () =>
        asOperator(id, (q) =>
          q(`INSERT INTO "Tenant" ("id", "name", "slug", "kind", "trialEndsOn") VALUES ($1, 'Kgoshi', 'kgoshi', 'LIVE', '2099-12-31')`, [id]),
        ),
      violates("Tenant_trial_has_an_end"),
    );
    // Each refusal wrote nothing; the one shaped as a trial is taken.
    await insert("Kgoshi Funeral Services (TRIAL)", "trial-kind-test", "2099-12-31");
    assert.equal(await kindOf(id), "TRIAL");
  });

  it("refuses a live parlour whose slug starts with trial-", async () => {
    const id = TRIAL_TEST_IDS[0];
    await assert.rejects(
      () =>
        asOperator(id, (q) =>
          q(`INSERT INTO "Tenant" ("id", "name", "slug", "kind") VALUES ($1, 'Kgoshi Funeral Services', 'trial-kind-test', 'LIVE')`, [id]),
        ),
      violates("Tenant_live_slug_is_not_a_trial"),
    );
    await assert.rejects(
      () => asOperator(TENANT_A.id, (q) => q(`UPDATE "Tenant" SET "slug" = 'trial-parlour-a' WHERE "id" = $1`, [TENANT_A.id])),
      violates("Tenant_live_slug_is_not_a_trial"),
    );
  });

  it("keeps (TRIAL) at the end of a trial parlour's letterhead name", async () => {
    const LETTERHEAD = /A trial parlour's letterhead ends in \(TRIAL\), so no paper printed in a trial passes for a real one\./;
    // The office's own role, through the letterhead it may edit.
    await assert.rejects(
      () =>
        asTenant(app, TENANT_T.id, (q) =>
          q(`UPDATE "TenantBranding" SET "legalName" = 'Kgoshi Funeral Services' WHERE "tenantId" = $1`, [TENANT_T.id]),
        ),
      LETTERHEAD,
    );
    await assert.rejects(
      () =>
        asOperator(TENANT_T.id, async (q) => {
          await q(`DELETE FROM "TenantBranding" WHERE "tenantId" = $1`, [TENANT_T.id]);
          await q(
            `INSERT INTO "TenantBranding" ("id", "tenantId", "legalName", "address", "phone")
             VALUES (gen_random_uuid(), $1, 'Kgoshi Funeral Services (DEMO)', 'Polokwane', '015 000 0000')`,
            [TENANT_T.id],
          );
        }),
      LETTERHEAD,
    );
    await asTenant(app, TENANT_T.id, (q) =>
      q(`UPDATE "TenantBranding" SET "legalName" = 'Kgoshi Funeral Services (TRIAL)' WHERE "tenantId" = $1`, [TENANT_T.id]),
    );
    // The Letterhead page puts it on for the owner, once, rather than stop
    // them for it.
    const saved: string[] = [];
    for (const legalName of ["Kgoshi Funeral Services", "Kgoshi Funeral Services (TRIAL)"]) {
      const row = await withActor(ownerT, purpose, (dal) =>
        dal.tenantBranding.upsert({ legalName, address: "Polokwane", phone: "015 000 0000" }),
      );
      saved.push(row.legalName);
    }
    assert.deepEqual(saved, ["Kgoshi Funeral Services (TRIAL)", "Kgoshi Funeral Services (TRIAL)"]);
    // A live parlour's letterhead is its own business.
    await asOperator(TENANT_A.id, (q) =>
      q(
        `INSERT INTO "TenantBranding" ("id", "tenantId", "legalName", "address", "phone")
         VALUES (gen_random_uuid(), $1, 'Parlour A Funerals', 'Marble Hall', '013 000 0000')`,
        [TENANT_A.id],
      ),
    );
    const live = await withActor(ownerA, purpose, (dal) =>
      dal.tenantBranding.upsert({ legalName: "Parlour A Funerals", address: "Marble Hall", phone: "013 000 0000" }),
    );
    assert.equal(live.legalName, "Parlour A Funerals");
  });
});

describe("a trial is never live", () => {
  const settings = { reminderDay: 5, howToPay: "Pay at the office.", holdDaysAfterClaim: 30 };

  it("refuses live message mode in a trial parlour, with the words the demonstration parlour gets", async () => {
    await assert.rejects(
      () => withActor(ownerT, purpose, (dal) => dal.messages.saveSettings({ mode: "LIVE", ...settings })),
      /^Refusal: A demo parlour cannot send live messages\. Its members are not real people\.$/,
    );
    await assert.rejects(
      () =>
        asOperator(TENANT_T.id, (q) => q(`UPDATE "MessageSettings" SET "mode" = 'LIVE' WHERE "tenantId" = $1`, [TENANT_T.id])),
      /A DEMO parlour cannot send live messages\. Its members are not real people\./,
    );
  });

  it("refuses a live message in a trial parlour", async () => {
    await assert.rejects(
      () =>
        withActor(ownerT, purpose, (dal) =>
          dal.unaudited.memberMessage.create({
            data: {
              tenantId: TENANT_T.id,
              memberId: MEMBER_T,
              kind: "MISSED_PREMIUM",
              period: CURRENT,
              channel: "SMS",
              toPhone: "+27820000101",
              body: "a real reminder to somebody who does not exist",
              status: "WAITING",
              demonstration: false,
            },
          }),
        ),
      /DEMO parlour holds no live messages/,
    );
  });

  it("opens the member app in a trial parlour in demonstration mode", async () => {
    const open = (tenantId: string) =>
      asTenant(app, tenantId, async (q) => (await q(`SELECT app_member_app_open($1) AS open`, [tenantId])).rows[0].open);
    assert.equal(await open(TENANT_T.id), true);
    await setMessageMode(TENANT_T.id, "OFF");
    assert.equal(await open(TENANT_T.id), false);
    // A live parlour in demonstration mode stays closed, as before.
    await setMessageMode(TENANT_A.id, "DEMONSTRATION");
    assert.equal(await open(TENANT_A.id), false);
  });

  it("shows a trial's numbers on Follow-up as demo numbers with no link to dial", async () => {
    // A made-up holder lapsed by one month, who may be phoned: on To phone.
    const holder = "3333aab3-3333-4333-8333-333333333333";
    await asOperator(TENANT_T.id, async (q) => {
      await q(
        `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName", "monthlyPremiumCents", "createdAt",
                               "messagePhone", "callConsent", "smsConsent", "messageConsentAt")
         VALUES ($1, $2, 'DEMO-03A', 'DEMO Tebogo Maake', 15000, $3, '+27820000301', true, true, app_now_utc())`,
        [holder, TENANT_T.id, `${TWO_BACK}-02T08:00:00Z`],
      );
      await q(
        `INSERT INTO "TrialAccountHolder" ("id", "tenantId", "memberId", "scenario", "origin")
         VALUES (gen_random_uuid(), $1, $2, 'MISSED_MAY_PHONE', 'SEEDED')`,
        [TENANT_T.id, holder],
      );
      await q(
        `INSERT INTO "PremiumEvent" ("id", "tenantId", "memberId", "kind", "amountCents", "period", "method")
         VALUES (gen_random_uuid(), $1, $2, 'RECEIVED', 15000, $3, 'CASH')`,
        [TENANT_T.id, holder, TWO_BACK],
      );
    });
    const list = await withActor(ownerT, purpose, (dal) => dal.followUp.list());
    assert.equal(list.demoParlour, true);
    const row = list.toPhone.find((r) => r.memberId === holder);
    assert.ok(row?.phone, "the made-up holder is on To phone with their number");
    assert.deepEqual(callNumber(row.phone, list.demoParlour), { text: "082 000 0301 (demo number)", href: null });
    // A live parlour's list still links.
    assert.equal((await withActor(ownerA, purpose, (dal) => dal.followUp.list())).demoParlour, false);
  });

  it("tells Follow-up and Messages the parlour is a trial, so they call it one as the banner does", async () => {
    const trial = await withActor(ownerT, purpose, async (dal) => ({
      followUp: await dal.followUp.list(),
      messages: await dal.messages.setup(),
    }));
    assert.equal(notLiveKind(trial.followUp), "TRIAL");
    assert.equal(notLiveKind(trial.messages), "TRIAL");
    assert.equal(followUpNotLiveNote("TRIAL").title, "Trial parlour");
    // The showcase is still a demonstration, and a live parlour neither.
    await setTenantKind(TENANT_B.id, "DEMO");
    const showcase = await withActor(ownerB, purpose, async (dal) => ({
      followUp: await dal.followUp.list(),
      messages: await dal.messages.setup(),
    }));
    assert.equal(notLiveKind(showcase.followUp), "DEMO");
    assert.equal(notLiveKind(showcase.messages), "DEMO");
    const live = await withActor(ownerA, purpose, async (dal) => ({
      followUp: await dal.followUp.list(),
      messages: await dal.messages.setup(),
    }));
    assert.equal(notLiveKind(live.followUp), null);
    assert.equal(notLiveKind(live.messages), null);
  });

  it("gives the member page's Messages card the answers the Messages page has, from two small reads", async () => {
    const both = (actor: Actor) =>
      withActor(actor, purpose, async (dal) => {
        const setup = await dal.messages.setup();
        return {
          card: await dal.messages.appReceipts(),
          page: { demoParlour: setup.demoParlour, trialParlour: setup.trialParlour, appOpen: setup.appOpen },
        };
      });
    const trial = await both(ownerT);
    assert.deepEqual(trial.card, { demoParlour: true, trialParlour: true, appOpen: true });
    assert.deepEqual(trial.card, trial.page);
    await setTenantKind(TENANT_B.id, "DEMO");
    const showcase = await both(ownerB);
    assert.deepEqual(showcase.card, showcase.page);
    assert.equal(notLiveKind(showcase.card), "DEMO");
    const live = await both(ownerA);
    assert.deepEqual(live.card, { demoParlour: false, trialParlour: false, appOpen: false });
    assert.deepEqual(live.card, live.page);
  });

  it("leaves a trial out of a total of live parlours", async () => {
    const parlours = [];
    for (const actor of [ownerA, ownerB, ownerT]) {
      const kind = await withActor(actor, purpose, async (dal) =>
        (await dal.unaudited.tenant.findUniqueOrThrow({ where: { id: actor.tenantId }, select: { kind: true } })).kind,
      );
      parlours.push({ kind, actor });
    }
    assert.deepEqual(
      parlours.map((p) => p.kind),
      ["LIVE", "LIVE", "TRIAL"],
    );
    const aggregated: string[] = [];
    for (const parlour of liveTenants(parlours)) {
      const members = await withActor(parlour.actor, { purpose: "cross-tenant LIVE aggregate" }, (dal) => dal.members.list());
      aggregated.push(...members.map((row) => row.id));
    }
    assert.deepEqual(aggregated.sort(), [MEMBER_A, MEMBER_B].sort());
    assert.equal(aggregated.includes(MEMBER_T), false);
  });

  it("a trial parlour publishes no public tribute page", async () => {
    const page = async (tenantId: string, caseId: string, draftId: string) =>
      asTenant(app, tenantId, (q) =>
        q(
          `INSERT INTO "TributePage" ("id", "tenantId", "caseId", "tributeDraftId", "token", "snapshot", "publishedByUserId")
           VALUES (gen_random_uuid(), $1, $2, $3, $4, '{}'::jsonb, $5)`,
          [tenantId, caseId, draftId, `trial-kind-${tenantId}`, tenantId === TENANT_T.id ? USER_T.id : USER_A.id],
        ),
      );
    const kase = "3333cccc-3333-4333-8333-333333333333";
    const draft = "3333dddd-3333-4333-8333-333333333333";
    await asOperator(TENANT_T.id, async (q) => {
      await q(`INSERT INTO "Case" ("id", "tenantId", "reference", "status") VALUES ($1, $2, 'C-0001', 'IN_PROGRESS')`, [
        kase,
        TENANT_T.id,
      ]);
      await q(
        `INSERT INTO "TributeDraft" ("id", "tenantId", "caseId", "body", "status", "approvedByUserId", "approvedAt")
         VALUES ($1, $2, $3, 'Made up for the trial.', 'APPROVED', $4, app_now_utc())`,
        [draft, TENANT_T.id, kase, USER_T.id],
      );
    });
    const NO_PAGE = /A trial parlour publishes no public page\. Its people are made up\./;
    await assert.rejects(() => page(TENANT_T.id, kase, draft), NO_PAGE);
    // The case file's Publish button, in the same words, before a page is
    // made: an approved draft is all it would otherwise need.
    await assert.rejects(
      () => withActor(ownerT, purpose, (dal) => dal.tributes.publish(kase)),
      (error: unknown) => error instanceof Error && NO_PAGE.test(error.message) && !("code" in error),
    );
    const count = await asTenant(app, TENANT_T.id, async (q) =>
      Number((await q(`SELECT count(*)::int AS n FROM "TributePage"`)).rows[0].n),
    );
    assert.equal(count, 0);
  });
});
