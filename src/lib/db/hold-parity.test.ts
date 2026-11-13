/**
 * One rule in two places: who is held for a person before anything is
 * written for them. The reminder list asks it in TypeScript
 * (appHoldReason, src/lib/member-messages.ts); the guards that decide what
 * may be placed in a member's app ask it in SQL (app_message_hold_reason,
 * first defined in migration 20261008090100 and last replaced in
 * 20261010090000_informant_member, the body that runs now).
 *
 *   npx tsx --test src/lib/db/hold-parity.test.ts
 *
 * The two are held together here, family by family, from the same rows,
 * read through the one select every loader uses (family-cases.ts). If they
 * drift, the office's list says one thing about a family and the database
 * does another, and the family that falls between them is the one who just
 * lost somebody.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { FAMILY_CASES, withFamilyCases } from "./family-cases";
import { holdReason } from "./push-permissions";
import { appHoldReason } from "@/lib/member-messages";
import { TENANT_A, USER_A, asOperator, clearFixtures, closeAdminPool, seedTwoTenants } from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const purpose = { purpose: "test the hold reasons agree", route: "/messages" };

/** The parlour has no settings row, so both sides use the default. */
const HOLD_DAYS = 30;

type Family = {
  name: string;
  expected: string | null;
  /** SQL run as the operator once the member exists. $1 the parlour, $2 the member. */
  history: string[];
  monthlyPremiumCents?: number;
  stopped?: boolean;
};

// Old enough to be outside the hold days, recent enough to be inside them.
const LONG_AGO = `(now() AT TIME ZONE 'UTC') - interval '90 days'`;
const TEN_DAYS_AGO = `(now() AT TIME ZONE 'UTC') - interval '10 days'`;

const caseFor = (status: string, openedAt: string, linked: boolean) =>
  `INSERT INTO "Case" ("id", "tenantId", "reference", "status", "openedAt", "memberId")
   VALUES (gen_random_uuid(), $1, 'P-' || left(gen_random_uuid()::text, 8), '${status}', ${openedAt}, ${linked ? "$2" : "NULL"})`;

// A decided claim names who decided it, when, and on what basis
// (Claim_decision_complete). The decision is a day after it was opened.
const claimFor = (status: string, openedAt: string, withCase: string | null) =>
  `INSERT INTO "Claim" ("id", "tenantId", "memberId", "caseId", "openedAt", "slaDueAt", "status",
                        "decidedAt", "decidedByUserId", "basis")
   VALUES (gen_random_uuid(), $1, $2,
           ${withCase ? `(SELECT "id" FROM "Case" WHERE "tenantId" = $1 AND "status" = '${withCase}' AND "memberId" IS NULL ORDER BY "openedAt" DESC LIMIT 1)` : "NULL"},
           ${openedAt}, ${openedAt} + interval '7 days', '${status}',
           ${status === "OPEN" ? "NULL, NULL, NULL" : `${openedAt} + interval '1 day', '${USER_A.id}', 'Decided for a test.'`})`;

// A funeral the member reports and arranges, on somebody else's cover: the
// case names no member, and its informant is the member only when a person
// linked them. Unlinked, the informant carries the member's own name and a
// number, and must hold nobody: nothing is matched by name or number.
const arrangedBy = (status: string, openedAt: string, linked: boolean) =>
  `WITH kase AS (
     INSERT INTO "Case" ("id", "tenantId", "reference", "status", "openedAt")
     VALUES (gen_random_uuid(), $1, 'P-' || left(gen_random_uuid()::text, 8), '${status}', ${openedAt})
     RETURNING "id")
   INSERT INTO "Informant" ("id", "tenantId", "caseId", "fullName", "phone", "contactConsent", "memberId")
   SELECT gen_random_uuid(), $1, kase."id", m."fullName", '+27820000001', true, ${linked ? `m."id"` : "NULL"}
     FROM kase, "Member" m
    WHERE m."id" = $2`;

const FAMILIES: Family[] = [
  { name: "a family with nothing to hold them", expected: null, history: [] },
  { name: "a member who asked for messages to stop", expected: "STOPPED", history: [caseFor("OPEN", LONG_AGO, true)], stopped: true },
  { name: "a family with a funeral case open, linked to the member", expected: "CASE_OPEN", history: [caseFor("OPEN", LONG_AGO, true)] },
  {
    name: "a family whose decided claim names a funeral case still in progress",
    expected: "CASE_OPEN",
    history: [caseFor("IN_PROGRESS", LONG_AGO, false), claimFor("APPROVED", LONG_AGO, "IN_PROGRESS")],
  },
  { name: "a family with a claim open", expected: "CLAIM_OPEN", history: [claimFor("OPEN", LONG_AGO, null)] },
  {
    name: "a family whose funeral case was opened ten days ago and is closed",
    expected: "RECENT_CASE",
    history: [caseFor("CLOSED", TEN_DAYS_AGO, true)],
  },
  { name: "a family whose claim was opened ten days ago and decided", expected: "RECENT_CLAIM", history: [claimFor("DECLINED", TEN_DAYS_AGO, null)] },
  { name: "a member who is not on cover", expected: "NOT_ON_COVER", history: [], monthlyPremiumCents: 0 },
  // Two reasons at once: only the order decides which a person reads.
  {
    name: "a family with a claim open and a funeral case open",
    expected: "CASE_OPEN",
    history: [caseFor("OPEN", LONG_AGO, true), claimFor("OPEN", LONG_AGO, null)],
  },
  {
    name: "a family with a funeral case and a claim both opened ten days ago and settled",
    expected: "RECENT_CASE",
    history: [caseFor("CLOSED", TEN_DAYS_AGO, true), claimFor("APPROVED", TEN_DAYS_AGO, null)],
  },
  {
    name: "a member not on cover, with a claim open",
    expected: "CLAIM_OPEN",
    history: [claimFor("OPEN", LONG_AGO, null)],
    monthlyPremiumCents: 0,
  },
  {
    name: "a family whose old funeral and old claim are both settled",
    expected: null,
    history: [caseFor("CLOSED", LONG_AGO, true), claimFor("APPROVED", LONG_AGO, null)],
  },
  // The member as the informant a person linked, on a funeral under nobody's
  // cover of theirs: held exactly as a funeral on their own cover holds them.
  { name: "a member arranging a funeral that is open, linked as its informant", expected: "CASE_OPEN", history: [arrangedBy("OPEN", LONG_AGO, true)] },
  {
    name: "a member who arranged a funeral opened ten days ago and closed, linked as its informant",
    expected: "RECENT_CASE",
    history: [arrangedBy("CLOSED", TEN_DAYS_AGO, true)],
  },
  {
    name: "a member who arranged a funeral long ago, linked as its informant",
    expected: null,
    history: [arrangedBy("CLOSED", LONG_AGO, true)],
  },
  {
    name: "a member not on cover, arranging a funeral that is open",
    expected: "CASE_OPEN",
    history: [arrangedBy("OPEN", LONG_AGO, true)],
    monthlyPremiumCents: 0,
  },
  {
    name: "a member who asked for messages to stop, arranging a funeral that is open",
    expected: "STOPPED",
    history: [arrangedBy("OPEN", LONG_AGO, true)],
    stopped: true,
  },
  {
    name: "an informant on an open funeral with the member's own name, whom nobody linked",
    expected: null,
    history: [arrangedBy("OPEN", LONG_AGO, false)],
  },
];

const members = new Map<string, string>();

before(async () => {
  await seedTwoTenants();
  for (const [index, family] of FAMILIES.entries()) {
    const id = randomUUID();
    members.set(family.name, id);
    await asOperator(TENANT_A.id, async (q) => {
      await q(
        `INSERT INTO "Member" ("id", "tenantId", "membershipNo", "fullName", "monthlyPremiumCents", "messagesStoppedAt")
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN (now() AT TIME ZONE 'UTC') END)`,
        [id, TENANT_A.id, `H-${index}`, `Hold Family ${index}`, family.monthlyPremiumCents ?? 15_000, family.stopped === true],
      );
      // A case that is not linked names no member, and Postgres refuses a
      // parameter a statement does not use.
      for (const sql of family.history) await q(sql, sql.includes("$2") ? [TENANT_A.id, id] : [TENANT_A.id]);
    });
  }
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

/** The same rows the reminder list reads, as the reminder list reads them. */
async function bothAnswers(memberId: string): Promise<{ database: string | null; application: string | null }> {
  return withActor(ownerA, purpose, async (dal) => {
    const member = await dal.unaudited.member.findUnique({
      where: { id: memberId },
      select: { messagesStoppedAt: true, monthlyPremiumCents: true, ...FAMILY_CASES },
    });
    return {
      database: await holdReason(dal.unaudited, TENANT_A.id, memberId),
      application: appHoldReason(member ? withFamilyCases(member) : null, new Date(), HOLD_DAYS),
    };
  });
}

describe("who is held for a person", () => {
  it("asks the same questions in the database as in the reminder list, in the same order", async () => {
    const answers: [string, { database: string | null; application: string | null; expected: string | null }][] = [];
    for (const family of FAMILIES) {
      answers.push([family.name, { ...(await bothAnswers(members.get(family.name)!)), expected: family.expected }]);
    }
    answers.push(["somebody on no parlour's book", { ...(await bothAnswers(randomUUID())), expected: "NO_MEMBER" }]);

    for (const [name, answer] of answers) {
      assert.equal(answer.database, answer.application, `${name}: the database and the reminder list disagree`);
      assert.equal(answer.database, answer.expected, `${name}: held for the wrong reason`);
    }
  });
});
