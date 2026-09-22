/**
 * The data access layer, and the question it exists to answer:
 * who looked at this family's file, and why.
 *
 *   npx tsx --test src/lib/db/dal.test.ts
 *
 * These run through the real PrismaClient as app_user, against a real
 * Postgres. `npm run db:up` first.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  MEMBER_A,
  MEMBER_B,
  CASE_A,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
} from "./test-support";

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

const enquiry = { purpose: "family enquiry by phone", route: "/members/[id]" };

/** Reads the trail directly, outside the DAL, so a test cannot be fooled by it. */
async function trail(tenantId: string) {
  return withActor(
    { userId: USER_A.id, tenantId, email: "test-harness", role: "OWNER" },
    { purpose: "test harness inspecting the trail" },
    async (dal) =>
      dal.unaudited.auditLog.findMany({
        orderBy: { at: "asc" },
        select: {
          tenantId: true,
          actorEmail: true,
          action: true,
          entity: true,
          entityId: true,
          purpose: true,
          route: true,
          meta: true,
        },
      }),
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

describe("reading a member", () => {
  it("records who read it, and why", async () => {
    await withActor(ownerA, enquiry, (dal) => dal.members.byId(MEMBER_A));

    const entries = await trail(TENANT_A.id);
    const read = entries.find((e) => e.entity === "Member" && e.action === "READ");

    assert.ok(read, "the read was not recorded at all");
    assert.equal(read.actorEmail, USER_A.email);
    assert.equal(read.entityId, MEMBER_A);
    assert.equal(read.purpose, "family enquiry by phone");
    assert.equal(read.route, "/members/[id]");
  });

  it("records the attempt even when the member does not exist", async () => {
    // Someone typing a member number that is not theirs looks exactly like
    // this. A trail that only records hits cannot show it happened.
    const absent = "99999999-9999-4999-8999-999999999999";
    const found = await withActor(ownerA, enquiry, (dal) => dal.members.byId(absent));

    assert.equal(found, null);

    const entries = await trail(TENANT_A.id);
    const read = entries.find((e) => e.entityId === absent);

    assert.ok(read, "a miss left no trace");
    assert.deepEqual(read.meta, { found: false });
  });

  it("records the attempt when the member belongs to another parlour", async () => {
    // Row-level security makes this return nothing. The attempt is still the
    // interesting part, and it is the only record that it happened.
    const found = await withActor(ownerA, enquiry, (dal) => dal.members.byId(MEMBER_B));

    assert.equal(found, null, "Parlour A read Parlour B's member");

    const entries = await trail(TENANT_A.id);
    assert.ok(entries.some((e) => e.entityId === MEMBER_B));
  });
});

describe("listing", () => {
  it("records one entry with a count, not one per member", async () => {
    await withActor(ownerA, { purpose: "monthly statement run" }, (dal) => dal.members.list());

    const reads = (await trail(TENANT_A.id)).filter(
      (e) => e.entity === "Member" && e.action === "READ",
    );

    assert.equal(reads.length, 1);
    assert.equal(reads[0].entityId, null);
    assert.deepEqual(reads[0].meta, { count: 1 });
  });
});

describe("the audit entry itself", () => {
  it("is stamped with the actor's own parlour, never one the caller chose", async () => {
    // There is no tenant parameter on withActor, deliberately. This asserts
    // the consequence: whatever else a request carries, the entry belongs to
    // the parlour the actor belongs to.
    await withActor(ownerB, enquiry, (dal) => dal.members.byId(MEMBER_B));

    const entries = await trail(TENANT_B.id);
    assert.ok(entries.length > 0);
    for (const e of entries) assert.equal(e.tenantId, TENANT_B.id);
  });

  it("is not visible to the other parlour", async () => {
    await withActor(ownerA, enquiry, (dal) => dal.members.byId(MEMBER_A));

    const theirs = (await trail(TENANT_B.id)).filter((e) => e.actorEmail === USER_A.email);
    assert.deepEqual(theirs, []);
  });

  it("rolls back with the work it describes", async () => {
    // A read inside a transaction that fails did not happen, so its record
    // must not survive either. Otherwise the trail accumulates events that
    // never took place, and stops being evidence of anything.
    await assert.rejects(
      withActor(ownerA, enquiry, async (dal) => {
        await dal.members.byId(MEMBER_A);
        throw new Error("something later in the handler failed");
      }),
      /something later in the handler failed/,
    );

    const entries = await trail(TENANT_A.id);
    assert.deepEqual(entries.filter((e) => e.entity === "Member"), []);
  });
});

describe("a write", () => {
  it("is recorded against the member it created", async () => {
    const created = await withActor(ownerA, { purpose: "new member signed up" }, (dal) =>
      dal.members.create({ membershipNo: "A-0002", fullName: "Kabelo Sithole" }),
    );

    const entries = await trail(TENANT_A.id);
    const write = entries.find((e) => e.action === "CREATE");

    assert.ok(write);
    assert.equal(write.entityId, created.id);
    assert.equal(write.purpose, "new member signed up");
  });
});

describe("asking who looked at a file", () => {
  it("answers, in order, with the reason each person gave", async () => {
    await withActor(ownerA, { purpose: "family enquiry by phone" }, (dal) =>
      dal.members.byId(MEMBER_A),
    );
    await withActor(ownerA, { purpose: "claim intake" }, (dal) => dal.members.byId(MEMBER_A));

    const who = await withActor(ownerA, { purpose: "access review" }, (dal) =>
      dal.auditTrail.forEntity("Member", MEMBER_A),
    );

    assert.deepEqual(
      who.map((w) => w.purpose),
      ["claim intake", "family enquiry by phone"],
    );
    for (const w of who) assert.equal(w.actorEmail, USER_A.email);
  });

  it("records the act of asking, since that is a read too", async () => {
    await withActor(ownerA, { purpose: "access review" }, (dal) =>
      dal.auditTrail.forEntity("Member", MEMBER_A),
    );

    const entries = await trail(TENANT_A.id);
    const meta = entries.find((e) => e.entity === "AuditLog");

    assert.ok(meta, "looking at who looked went unrecorded");
    assert.equal(meta.purpose, "access review");
  });
});

describe("the purpose", () => {
  it("is required, because a trail that cannot say why is hard to defend", async () => {
    await assert.rejects(
      withActor(ownerA, { purpose: "  " }, (dal) => dal.members.byId(MEMBER_A)),
      /needs a stated purpose/,
    );
  });

  it("is required before any work is done, not after", async () => {
    // Otherwise the read happens and only the record is missing, which is the
    // worst of both outcomes.
    await assert.rejects(
      withActor(ownerA, { purpose: "" }, (dal) => dal.cases.byId(CASE_A)),
      /needs a stated purpose/,
    );

    assert.deepEqual(await trail(TENANT_A.id), []);
  });
});
