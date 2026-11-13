/**
 * The member's own cover page, its payments and the parlour's plans,
 * through the member's data layer and the database together: what a
 * member's phone is given of their plan and their claims, that the plans
 * are the parlour's own and are never shown to a family held for a funeral
 * or a claim, and how far back the payment record goes.
 *
 *   npx tsx --test src/lib/db/member-cover.test.ts
 *
 * Each test starts from a fresh pair of parlours. The member reads through
 * withMember, as app_member, exactly as /my does; the family's hold is
 * asked as app_user for the member, as /my does.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import type { MemberPrincipal } from "./member";
import { withMember } from "./member-dal";
import { bereavementHold, otherPlansFor } from "@/lib/auth/member-hold";
import { previousPremiumPeriod } from "@/lib/book-position";
import { paymentRecord, recordStartsAtJoining } from "@/lib/member-cover";
import { parlourDayOf } from "@/lib/parlour-time";
import {
  TENANT_A,
  TENANT_B,
  MEMBER_A,
  MEMBER_A2,
  MEMBER_B,
  CASE_A,
  USER_A,
  addFixtureInformant,
  addFixtureMember,
  asOperator,
  clearFixtures,
  closeAdminPool,
  enrolFixturePhone,
  seedTwoTenants,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const inspect = { purpose: "test harness inspecting the member's app" };
const reads = { purpose: "test: member reads their own cover", route: "/my" };

const PREMIUM = 15_000;
const CURRENT = parlourDayOf(new Date()).slice(0, 7);

function monthsBack(count: number): string {
  let period = CURRENT;
  for (let i = 0; i < count; i += 1) period = previousPremiumPeriod(period) as string;
  return period;
}

let phoneA: MemberPrincipal;

/** A plan as the operator writes one: under the database's rules, as the office's would be. */
async function addPlan(
  tenantId: string,
  name: string,
  tier: "BRONZE" | "SILVER" | "GOLD" | "PLATINUM",
  opts: { premium?: number; cover?: number | null; benefits?: string[]; retired?: boolean } = {},
): Promise<string> {
  return asOperator(tenantId, async (q) => {
    const { rows } = await q(
      `INSERT INTO "Plan" ("id", "tenantId", "name", "tier", "monthlyPremiumCents", "coverAmountCents", "benefits")
       VALUES (gen_random_uuid(), $1, $2, $3::"PlanTier", $4, $5, $6) RETURNING "id"`,
      [tenantId, name, tier, opts.premium ?? PREMIUM, opts.cover ?? null, opts.benefits ?? []],
    );
    if (opts.retired) await q(`UPDATE "Plan" SET "retiredAt" = app_now_utc() WHERE "id" = $1`, [rows[0].id]);
    return rows[0].id as string;
  });
}

async function putOnPlan(tenantId: string, memberId: string, planId: string | null): Promise<void> {
  await asOperator(tenantId, (q) => q(`UPDATE "Member" SET "planId" = $2 WHERE "id" = $1`, [memberId, planId]));
}

/**
 * A claim for a member, opened `daysAgo` days ago. A decided one names who
 * decided it and on what basis, which the member's phone must never be
 * given.
 */
async function addClaim(
  tenantId: string,
  memberId: string,
  status: "OPEN" | "APPROVED" | "DECLINED",
  daysAgo: number,
): Promise<string> {
  return asOperator(tenantId, async (q) => {
    const opened = `app_now_utc() - make_interval(days => $3)`;
    const { rows } = await q(
      `INSERT INTO "Claim" ("id", "tenantId", "memberId", "openedAt", "slaDueAt", "status",
                            "decidedAt", "decidedByUserId", "basis")
       SELECT gen_random_uuid(), $1, $2, ${opened}, ${opened} + interval '7 days', $4::"ClaimStatus",
              ${status === "OPEN" ? "NULL, NULL, NULL" : `${opened} + interval '1 day', u."id", 'Written for the underwriter.'`}
         FROM "User" u WHERE u."tenantId" = $1 ORDER BY u."createdAt", u."id" LIMIT 1
       RETURNING "id"`,
      [tenantId, memberId, daysAgo, status],
    );
    return rows[0].id as string;
  });
}

async function addPremium(memberId: string, period: string, method = "CASH"): Promise<void> {
  await asOperator(TENANT_A.id, (q) =>
    q(
      `INSERT INTO "PremiumEvent" ("id", "tenantId", "memberId", "kind", "amountCents", "period", "method")
       VALUES (gen_random_uuid(), $1, $2, 'RECEIVED', $3, $4, $5::"PaymentMethod")`,
      [TENANT_A.id, memberId, PREMIUM, period, method],
    ),
  );
}

/** Everything written in parlour A's trail, oldest first. */
async function trailA() {
  return withActor(ownerA, inspect, (dal) => dal.unaudited.auditLog.findMany({ orderBy: { at: "asc" } }));
}

before(async () => {
  await seedTwoTenants();
});

beforeEach(async () => {
  await seedTwoTenants();
  await asOperator(TENANT_A.id, (q) =>
    q(`UPDATE "Member" SET "monthlyPremiumCents" = $2 WHERE "id" = $1`, [MEMBER_A, PREMIUM]),
  );
  phoneA = await enrolFixturePhone(TENANT_A.id, MEMBER_A);
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("the member's own cover", () => {
  it("shows a member their own plan as the parlour listed it", async () => {
    const silver = await addPlan(TENANT_A.id, "Silver family", "SILVER", {
      cover: 1_000_000,
      benefits: ["Standard coffin", "Hearse to the graveside"],
    });
    await putOnPlan(TENANT_A.id, MEMBER_A, silver);

    const cover = await withMember(phoneA, reads, (dal) => dal.cover());

    assert.deepEqual(cover?.plan, {
      name: "Silver family",
      tier: "SILVER",
      coverAmountCents: 1_000_000,
      benefits: ["Standard coffin", "Hearse to the graveside"],
    });
    assert.equal(cover?.member.monthlyPremiumCents, PREMIUM);
  });

  it("shows a member with no plan none, and their premium still", async () => {
    const cover = await withMember(phoneA, reads, (dal) => dal.cover());
    assert.equal(cover?.plan, null);
    assert.equal(cover?.member.monthlyPremiumCents, PREMIUM);
  });

  it("shows a member their own claims, newest first, with only their status and dates", async () => {
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lindiwe Mokoena" });
    const older = await addClaim(TENANT_A.id, MEMBER_A, "DECLINED", 200);
    const newer = await addClaim(TENANT_A.id, MEMBER_A, "OPEN", 100);
    await addClaim(TENANT_A.id, MEMBER_A2, "OPEN", 50);
    await addClaim(TENANT_B.id, MEMBER_B, "OPEN", 50);

    const cover = await withMember(phoneA, reads, (dal) => dal.cover());

    assert.deepEqual(
      cover?.claims.map((claim) => [claim.id, claim.status]),
      [
        [newer, "OPEN"],
        [older, "DECLINED"],
      ],
      "their own two, and not the other member's or the other parlour's",
    );
    for (const claim of cover?.claims ?? []) {
      assert.deepEqual(Object.keys(claim).sort(), ["decidedAt", "id", "openedAt", "status"]);
    }
    assert.ok(cover?.claims[1].decidedAt instanceof Date, "a decided claim says when");
    assert.equal(cover?.claims[0].decidedAt, null);
    assert.doesNotMatch(JSON.stringify(cover), /underwriter/, "the basis never reaches the phone");
    const read = (await trailA()).find((entry) => entry.entity === "Member" && entry.action === "READ");
    assert.equal(read?.actorMemberId, MEMBER_A);
    assert.equal((read?.meta as { claims?: number } | null)?.claims, 2);
  });

  it("uses the parlour's word for the main member, and Member before the parlour has a letterhead", async () => {
    const before = await withMember(phoneA, reads, (dal) => dal.cover());
    assert.equal(before?.memberTerm, "MEMBER");
    assert.equal(before?.letterhead, null);

    await asOperator(TENANT_A.id, (q) =>
      q(
        `INSERT INTO "TenantBranding" ("id", "tenantId", "legalName", "address", "phone", "memberTerm")
         VALUES (gen_random_uuid(), $1, 'Mokoena Funerals', '1 Main Road, Marble Hall', '013 261 0000', 'PRINCIPAL_MEMBER')`,
        [TENANT_A.id],
      ),
    );
    const after = await withMember(phoneA, reads, (dal) => dal.cover());
    assert.equal(after?.memberTerm, "PRINCIPAL_MEMBER");
    assert.equal(after?.letterhead?.phone, "013 261 0000");
  });
});

describe("the payment record on the member's phone", () => {
  it("is this month and the 12 before it for a member who joined long ago", async () => {
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Member" SET "createdAt" = $2 WHERE "id" = $1`, [MEMBER_A, `${monthsBack(24)}-02T08:00:00Z`]),
    );
    await addPremium(MEMBER_A, CURRENT, "EFT");
    await addPremium(MEMBER_A, monthsBack(12));
    await addPremium(MEMBER_A, monthsBack(13));

    const cover = await withMember(phoneA, reads, (dal) => dal.cover());
    assert.ok(cover);
    const joinedPeriod = parlourDayOf(cover.member.createdAt).slice(0, 7);
    const lines = paymentRecord({
      monthlyPremiumCents: cover.member.monthlyPremiumCents,
      premiums: cover.premiums,
      currentPeriod: CURRENT,
      joinedPeriod,
    });

    assert.equal(lines.length, 13);
    assert.equal(lines[0].period, CURRENT);
    assert.equal(lines[0].state, "PAID");
    assert.equal(lines[0].receipt?.method, "EFT");
    assert.equal(lines[12].period, monthsBack(12));
    assert.equal(lines[12].state, "PAID");
    assert.ok(!lines.some((line) => line.period === monthsBack(13)), "the 13th month back is not in the record");
    assert.equal(lines[1].state, "MISSED");
    assert.equal(recordStartsAtJoining(lines, joinedPeriod), false);
  });

  it("stops at the month the member joined", async () => {
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Member" SET "createdAt" = $2 WHERE "id" = $1`, [MEMBER_A, `${monthsBack(3)}-02T08:00:00Z`]),
    );

    const cover = await withMember(phoneA, reads, (dal) => dal.cover());
    assert.ok(cover);
    const joinedPeriod = parlourDayOf(cover.member.createdAt).slice(0, 7);
    const lines = paymentRecord({
      monthlyPremiumCents: cover.member.monthlyPremiumCents,
      premiums: cover.premiums,
      currentPeriod: CURRENT,
      joinedPeriod,
    });

    assert.deepEqual(
      lines.map((line) => line.period),
      [CURRENT, monthsBack(1), monthsBack(2), monthsBack(3)],
    );
    assert.equal(recordStartsAtJoining(lines, joinedPeriod), true);
  });
});

describe("the parlour's plans in the member's app", () => {
  const asks = { purpose: "test: member's app asks about the parlour's plans", route: "/my/plans" };

  it("are the member's own parlour's plans on offer, in the parlour's order, and no other parlour's", async () => {
    const gold = await addPlan(TENANT_A.id, "Gold", "GOLD", { premium: 22_000, cover: 1_500_000 });
    const bronze = await addPlan(TENANT_A.id, "Bronze", "BRONZE", { premium: 8_000 });
    await addPlan(TENANT_A.id, "Silver", "SILVER", { retired: true });
    await addPlan(TENANT_B.id, "Platinum", "PLATINUM", { premium: 30_000 });
    await putOnPlan(TENANT_A.id, MEMBER_A, bronze);

    const list = await withMember(phoneA, asks, (dal) => dal.plans());

    assert.deepEqual(
      list.plans.map((plan) => plan.id),
      [bronze, gold],
      "on offer only, cheapest tier first, and nothing of parlour B's",
    );
    assert.equal(list.ownPlanId, bronze);
    const shown = await otherPlansFor(phoneA, asks);
    assert.deepEqual(shown?.plans.map((plan) => plan.id), [bronze, gold]);
    const planReads = (await trailA()).filter((entry) => entry.entity === "Plan");
    assert.equal(planReads.length, 2, "each read of the plans is in the trail");
    for (const entry of planReads) {
      assert.equal(entry.actorMemberId, MEMBER_A);
      assert.equal(entry.actorId, null);
      assert.equal((entry.meta as { count?: number } | null)?.count, 2);
    }
  });

  it("are not offered when the parlour lists no plan but the member's own", async () => {
    assert.equal(await otherPlansFor(phoneA, asks), null, "no plans at all");

    const silver = await addPlan(TENANT_A.id, "Silver", "SILVER");
    await putOnPlan(TENANT_A.id, MEMBER_A, silver);
    await addPlan(TENANT_A.id, "Bronze", "BRONZE", { retired: true });
    assert.equal(await otherPlansFor(phoneA, asks), null, "only their own on offer, the other retired");

    await addPlan(TENANT_A.id, "Gold", "GOLD");
    assert.notEqual(await otherPlansFor(phoneA, asks), null, "once another is on offer");
  });

  const HELD: [string, () => Promise<unknown>][] = [
    [
      "CASE_OPEN",
      () =>
        asOperator(TENANT_A.id, (q) => q(`UPDATE "Case" SET "memberId" = $2 WHERE "id" = $1`, [CASE_A, MEMBER_A])),
    ],
    ["CLAIM_OPEN", () => addClaim(TENANT_A.id, MEMBER_A, "OPEN", 90)],
    [
      "RECENT_CASE",
      () =>
        asOperator(TENANT_A.id, (q) =>
          q(
            `INSERT INTO "Case" ("id", "tenantId", "reference", "status", "openedAt", "memberId")
             VALUES (gen_random_uuid(), $1, 'A-C-RECENT', 'CLOSED', app_now_utc() - interval '10 days', $2)`,
            [TENANT_A.id, MEMBER_A],
          ),
        ),
    ],
    ["RECENT_CLAIM", () => addClaim(TENANT_A.id, MEMBER_A, "APPROVED", 10)],
  ];

  for (const [reason, holdFamily] of HELD) {
    it(`are never shown while the family is held for a funeral or a claim (${reason}), and are not even read`, async () => {
      await addPlan(TENANT_A.id, "Gold", "GOLD");
      await addPlan(TENANT_A.id, "Silver", "SILVER");
      await holdFamily();

      assert.equal(await bereavementHold(phoneA, asks), reason);
      assert.equal(await otherPlansFor(phoneA, asks), null);

      const trail = await trailA();
      assert.equal(trail.filter((entry) => entry.entity === "Plan").length, 0, "the plans were never read");
      const checks = trail.filter((entry) => entry.entity === "Member" && entry.route === "/my/plans");
      assert.equal(checks.length, 2, "both questions about the family are in the trail");
      for (const entry of checks) {
        assert.equal(entry.actorMemberId, MEMBER_A, "asked as app_user, recorded as the member");
        assert.equal(entry.actorId, null);
        assert.equal(entry.entityId, MEMBER_A);
        assert.deepEqual(entry.meta, { familyHeld: true });
      }
    });
  }

  it("are never shown to a member arranging a funeral as the informant the office linked, and are again once the link is off", async () => {
    const caseFile = { purpose: "link a funeral case's informant to their own cover", route: `/cases/${CASE_A}` };
    await addPlan(TENANT_A.id, "Gold", "GOLD");
    // The informant has the member's own name. Nothing is matched by it.
    await addFixtureInformant(TENANT_A.id, CASE_A, { name: "Thandi Mokoena" });
    assert.equal(await bereavementHold(phoneA, asks), null);
    assert.notEqual(await otherPlansFor(phoneA, asks), null);

    await withActor(ownerA, caseFile, (dal) => dal.cases.linkInformant(CASE_A, "A-0001"));
    assert.equal(await bereavementHold(phoneA, asks), "CASE_OPEN");
    assert.equal(await otherPlansFor(phoneA, asks), null);

    await withActor(ownerA, caseFile, (dal) => dal.cases.unlinkInformant(CASE_A));
    assert.equal(await bereavementHold(phoneA, asks), null);
    assert.notEqual(await otherPlansFor(phoneA, asks), null);
  });

  it("are shown to a family whose funeral and claim are long settled", async () => {
    await addPlan(TENANT_A.id, "Gold", "GOLD");
    await asOperator(TENANT_A.id, (q) =>
      q(
        `INSERT INTO "Case" ("id", "tenantId", "reference", "status", "openedAt", "memberId")
         VALUES (gen_random_uuid(), $1, 'A-C-OLD', 'CLOSED', app_now_utc() - interval '200 days', $2)`,
        [TENANT_A.id, MEMBER_A],
      ),
    );
    await addClaim(TENANT_A.id, MEMBER_A, "APPROVED", 200);

    assert.equal(await bereavementHold(phoneA, asks), null);
    assert.notEqual(await otherPlansFor(phoneA, asks), null);
  });

  it("are not hidden by a stop on messages alone, and a stop never hides a funeral behind it", async () => {
    await addPlan(TENANT_A.id, "Gold", "GOLD");
    await asOperator(TENANT_A.id, (q) =>
      q(`UPDATE "Member" SET "messagesStoppedAt" = app_now_utc() WHERE "id" = $1`, [MEMBER_A]),
    );
    assert.notEqual(await otherPlansFor(phoneA, asks), null, "a stop is about messages, not the member's own app");

    // The database's own answer for messages would read STOPPED here and
    // never ask about the claim.
    await addClaim(TENANT_A.id, MEMBER_A, "OPEN", 90);
    assert.equal(await bereavementHold(phoneA, asks), "CLAIM_OPEN");
    assert.equal(await otherPlansFor(phoneA, asks), null);
  });

  it("are asked about only for the member's own family, not another member's in the parlour", async () => {
    await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lindiwe Mokoena" });
    await addPlan(TENANT_A.id, "Gold", "GOLD");
    await addClaim(TENANT_A.id, MEMBER_A2, "OPEN", 5);

    assert.equal(await bereavementHold(phoneA, asks), null);
    assert.notEqual(await otherPlansFor(phoneA, asks), null);
  });
});
