/**
 * The office's plans, through the data access layer: who may add and retire
 * one, what enrolling on one fills in, what changing a member's plan leaves
 * alone, and what a certificate keeps of it. The database's own refusals
 * are in plans-and-calls.test.ts; this is what the office is told first.
 *
 *   npx tsx --test src/lib/db/plans.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, PlanNotOfferedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { isCertificateSnapshot } from "@/lib/book-papers";
import type { PlanInput } from "@/lib/plans";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  DRIVER_A,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const staffA: Actor = { ...ownerA, role: "STAFF" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };

const purpose = { purpose: "test the parlour's plans", route: "/plans" };

const SILVER: PlanInput = {
  name: "Silver",
  tier: "SILVER",
  monthlyPremiumCents: 15_000,
  coverAmountCents: 1_000_000,
  benefits: ["Standard coffin", "Hearse to the graveside"],
};

const GOLD: PlanInput = {
  name: "Gold",
  tier: "GOLD",
  monthlyPremiumCents: 22_000,
  coverAmountCents: 1_500_000,
  benefits: ["Casket of the family's choice", "Tent and 50 chairs"],
};

function addPlan(input: PlanInput, actor: Actor = ownerA) {
  return withActor(actor, purpose, (dal) => dal.plans.add(input));
}

async function auditRows(actor: Actor, entity: string) {
  return withActor(actor, purpose, (dal) =>
    dal.unaudited.auditLog.findMany({ where: { entity }, orderBy: { at: "asc" } }),
  );
}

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

describe("who may set up the parlour's plans", () => {
  it("lets the owner add a plan, with who added it", async () => {
    const plan = await addPlan(SILVER);
    assert.equal(plan.createdByUserId, USER_A.id);
    assert.deepEqual(plan.benefits, SILVER.benefits);
    assert.equal(plan.retiredAt, null);
  });

  it("lets staff read the plans but refuses them adding or retiring one, and records the refusal", async () => {
    const plan = await addPlan(SILVER);
    const listed = await withActor(staffA, purpose, (dal) => dal.plans.list());
    assert.equal(listed.length, 1);

    await assert.rejects(() => addPlan(GOLD, staffA), AccessDeniedError);
    await assert.rejects(
      () => withActor(staffA, purpose, (dal) => dal.plans.retire(plan.id)),
      AccessDeniedError,
    );
    const denied = (await auditRows(ownerA, "Plan")).filter((row) => row.action === "ACCESS_DENIED");
    assert.equal(denied.length, 2);
  });

  it("refuses a driver the plans altogether, as it refuses them the book", async () => {
    await assert.rejects(() => withActor(driverA, purpose, (dal) => dal.plans.list()), AccessDeniedError);
  });

  it("records a read of the plans as one row with counts", async () => {
    await addPlan(SILVER);
    await withActor(ownerA, purpose, (dal) => dal.plans.list());
    const reads = (await auditRows(ownerA, "Plan")).filter((row) => row.action === "READ");
    assert.equal(reads.length, 1);
    assert.deepEqual(reads[0].meta, { offered: 1, retired: 0 });
  });

  it("refuses a second plan on offer with the same name, whatever its case", async () => {
    await addPlan(SILVER);
    await assert.rejects(() => addPlan({ ...SILVER, name: "SILVER" }), /A plan called SILVER is already offered/);
  });

  it("refuses a benefit line members could read as selling, before the database is asked", async () => {
    await assert.rejects(
      () => addPlan({ ...GOLD, benefits: ["Upgrade to Platinum at any time"] }),
      /reads as selling/,
    );
  });

  it("keeps one parlour's plans out of another's list", async () => {
    await addPlan(SILVER);
    const seenByB = await withActor(ownerB, purpose, (dal) => dal.plans.list());
    assert.deepEqual(seenByB, []);
  });
});

describe("stopping offering a plan", () => {
  it("retires it once, lists it after those still offered, and leaves its members on it", async () => {
    const silver = await addPlan(SILVER);
    await addPlan(GOLD);
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({ membershipNo: "A-PLAN-1", fullName: "Kgaugelo Mahlangu", planId: silver.id }),
    );

    const retired = await withActor(ownerA, purpose, (dal) => dal.plans.retire(silver.id));
    assert.ok(retired.retiredAt);
    assert.equal(retired.retiredByUserId, USER_A.id);

    const listed = await withActor(ownerA, purpose, (dal) => dal.plans.list());
    assert.deepEqual(
      listed.map((plan) => [plan.name, plan.retiredAt === null, plan.members]),
      [
        ["Gold", true, 0],
        ["Silver", false, 1],
      ],
    );
    const file = await withActor(ownerA, purpose, (dal) => dal.members.file(member.id));
    assert.equal(file?.plan?.id, silver.id);

    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.plans.retire(silver.id)),
      /already no longer offered/,
    );
  });

  it("frees the name, so new terms can be a new plan called the same", async () => {
    const old = await addPlan(SILVER);
    await withActor(ownerA, purpose, (dal) => dal.plans.retire(old.id));
    const renewed = await addPlan({ ...SILVER, monthlyPremiumCents: 16_500 });
    assert.notEqual(renewed.id, old.id);
  });
});

describe("a member and their plan", () => {
  it("takes the plan's listed premium when enrolled on a plan with no premium given", async () => {
    const silver = await addPlan(SILVER);
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({ membershipNo: "A-PLAN-2", fullName: "Palesa Thobejane", planId: silver.id }),
    );
    assert.equal(member.planId, silver.id);
    assert.equal(member.monthlyPremiumCents, 15_000);
  });

  it("keeps the premium typed at the desk when it differs from the plan's", async () => {
    const silver = await addPlan(SILVER);
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({
        membershipNo: "A-PLAN-3",
        fullName: "Lesedi Mampuru",
        planId: silver.id,
        monthlyPremiumCents: 14_000,
      }),
    );
    assert.equal(member.monthlyPremiumCents, 14_000);
  });

  it("refuses to enrol a member on a plan no longer offered, with an error the form shows under the plan", async () => {
    const silver = await addPlan(SILVER);
    await withActor(ownerA, purpose, (dal) => dal.plans.retire(silver.id));
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.members.create({ membershipNo: "A-PLAN-4", fullName: "Thabo Magagane", planId: silver.id }),
        ),
      (error: Error) => {
        assert.ok(error instanceof PlanNotOfferedError);
        assert.match(error.message, /only on a plan the parlour still offers/);
        return true;
      },
    );
  });

  it("refuses a plan id that is not one, as it refuses another parlour's, before the database is asked", async () => {
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.members.create({ membershipNo: "A-PLAN-6", fullName: "Palesa Thobejane", planId: "gold" }),
        ),
      (error: Error) => {
        assert.ok(error instanceof PlanNotOfferedError);
        assert.match(error.message, /not one of this parlour's/);
        return true;
      },
    );
  });

  it("refuses another parlour's plan as if it were not there", async () => {
    const plansOfB = await addPlan(SILVER, ownerB);
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.members.create({ membershipNo: "A-PLAN-5", fullName: "Refilwe Kgoete", planId: plansOfB.id }),
        ),
      /not one of this parlour's/,
    );
  });

  it("changes the plan without changing what the member pays, and records from and to", async () => {
    const silver = await addPlan(SILVER);
    const gold = await addPlan(GOLD);
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({ membershipNo: "A-PLAN-6", fullName: "Tshepo Makola", planId: silver.id }),
    );

    const moved = await withActor(staffA, purpose, (dal) => dal.members.setPlan(member.id, gold.id));
    assert.equal(moved.planId, gold.id);
    assert.equal(moved.monthlyPremiumCents, 15_000, "a new plan re-rated the member's premium");

    const none = await withActor(staffA, purpose, (dal) => dal.members.setPlan(member.id, null));
    assert.equal(none.planId, null);

    const updates = (await auditRows(ownerA, "Member")).filter(
      (row) => row.action === "UPDATE" && row.entityId === member.id,
    );
    assert.deepEqual(
      updates.map((row) => row.meta),
      [
        { fromPlanId: silver.id, toPlanId: gold.id },
        { fromPlanId: gold.id, toPlanId: null },
      ],
    );
  });

  it("lets a member on a retired plan be saved unchanged, and moved off it, but never back on", async () => {
    const silver = await addPlan(SILVER);
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({ membershipNo: "A-PLAN-7", fullName: "Mpho Mokwena", planId: silver.id }),
    );
    await withActor(ownerA, purpose, (dal) => dal.plans.retire(silver.id));

    const same = await withActor(ownerA, purpose, (dal) => dal.members.setPlan(member.id, silver.id));
    assert.equal(same.planId, silver.id);
    await withActor(ownerA, purpose, (dal) => dal.members.setPlan(member.id, null));
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.members.setPlan(member.id, silver.id)),
      /only on a plan the parlour still offers/,
    );
  });
});

describe("permission to phone a member", () => {
  it("is saved with the number and recorded in the trail without the number", async () => {
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({ membershipNo: "A-CALL-1", fullName: "Kagiso Phala", monthlyPremiumCents: 10_000 }),
    );
    const saved = await withActor(ownerA, purpose, (dal) =>
      dal.members.setMessageContact(member.id, {
        phone: "082 555 0190",
        smsConsent: false,
        whatsappConsent: false,
        callConsent: true,
      }),
    );
    assert.equal(saved.callConsent, true);
    const [update] = (await auditRows(ownerA, "Member")).filter((row) => row.action === "UPDATE");
    assert.equal((update.meta as Record<string, unknown>).calls, true);
    assert.doesNotMatch(JSON.stringify(update.meta), /555/);
  });

  it("is refused without a number, and is never assumed when the caller leaves it out", async () => {
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({ membershipNo: "A-CALL-2", fullName: "Neo Ledwaba", monthlyPremiumCents: 10_000 }),
    );
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.members.setMessageContact(member.id, {
            phone: null,
            smsConsent: false,
            whatsappConsent: false,
            callConsent: true,
          }),
        ),
      /Record the number they gave/,
    );
    await withActor(ownerA, purpose, (dal) =>
      dal.members.setMessageContact(member.id, {
        phone: "082 555 0191",
        smsConsent: false,
        whatsappConsent: false,
        callConsent: true,
      }),
    );
    const resaved = await withActor(ownerA, purpose, (dal) =>
      dal.members.setMessageContact(member.id, { phone: "082 555 0191", smsConsent: true, whatsappConsent: false }),
    );
    assert.equal(resaved.callConsent, false);
  });
});

describe("the parlour's word for the main member", () => {
  it("is Member until the parlour chooses, and is saved with the letterhead", async () => {
    assert.equal(await withActor(ownerA, purpose, (dal) => dal.tenantBranding.memberTerm()), "MEMBER");
    await withActor(ownerA, purpose, (dal) =>
      dal.tenantBranding.upsert({
        legalName: "Parlour A Memorial",
        address: "1 Main Road",
        phone: "+27130000001",
        memberTerm: "PRINCIPAL_MEMBER",
      }),
    );
    assert.equal(await withActor(ownerA, purpose, (dal) => dal.tenantBranding.memberTerm()), "PRINCIPAL_MEMBER");
    assert.equal(await withActor(ownerB, purpose, (dal) => dal.tenantBranding.memberTerm()), "MEMBER");

    // A letterhead saved without the choice keeps the word already chosen.
    await withActor(ownerA, purpose, (dal) =>
      dal.tenantBranding.upsert({ legalName: "Parlour A Memorial", address: "2 Main Road", phone: "+27130000001" }),
    );
    assert.equal(await withActor(ownerA, purpose, (dal) => dal.tenantBranding.memberTerm()), "PRINCIPAL_MEMBER");
  });

  it("refuses a word that is not on the list", async () => {
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.tenantBranding.upsert({
            legalName: "Parlour A Memorial",
            address: "1 Main Road",
            phone: "+27130000001",
            memberTerm: "BENEFICIARY" as never,
          }),
        ),
      /from the list/,
    );
  });
});

describe("a certificate issued for a member on a plan", () => {
  it("keeps the plan and the parlour's word as they were that day", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.tenantBranding.upsert({
        legalName: "Parlour A Memorial",
        address: "1 Main Road",
        phone: "+27130000001",
        memberTerm: "POLICY_HOLDER",
      }),
    );
    const silver = await addPlan(SILVER);
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({ membershipNo: "A-CERT-P", fullName: "Dineo Magagane", planId: silver.id }),
    );
    const certificate = await withActor(ownerA, purpose, (dal) => dal.members.issueCertificate(member.id));
    await withActor(ownerA, purpose, (dal) => dal.plans.retire(silver.id));
    await withActor(ownerA, purpose, (dal) => dal.members.setPlan(member.id, null));

    assert.ok(isCertificateSnapshot(certificate.snapshot));
    const snapshot = certificate.snapshot;
    assert.equal(snapshot.memberTerm, "POLICY_HOLDER");
    assert.deepEqual(snapshot.plan, {
      name: "Silver",
      tier: "SILVER",
      coverAmountCents: 1_000_000,
      benefits: ["Standard coffin", "Hearse to the graveside"],
    });
  });

  it("says no plan for a member on none", async () => {
    await withActor(ownerA, purpose, (dal) =>
      dal.tenantBranding.upsert({ legalName: "Parlour A Memorial", address: "1 Main Road", phone: "+27130000001" }),
    );
    const member = await withActor(ownerA, purpose, (dal) =>
      dal.members.create({ membershipNo: "A-CERT-N", fullName: "Lineo Magagane", monthlyPremiumCents: 9_000 }),
    );
    const certificate = await withActor(ownerA, purpose, (dal) => dal.members.issueCertificate(member.id));
    const snapshot = certificate.snapshot as { plan?: unknown; memberTerm?: string };
    assert.equal(snapshot.plan, null);
    assert.equal(snapshot.memberTerm, "MEMBER");
  });
});
