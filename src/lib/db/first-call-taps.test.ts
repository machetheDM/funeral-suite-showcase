/**
 * A first call taken on the tablet (migration 20261024170000), against the
 * real database: it is a draft in the office's Intake, never a case; sent
 * twice it is one draft; its words stay out of the trail and off the run
 * the tablet carries; and a driver, for whom Intake is closed, cannot send
 * one.
 *
 *   npx tsx --test src/lib/db/first-call-taps.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  DRIVER_A,
  TENANT_A,
  USER_A,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";
import { FIELD_REFUSALS, type FieldFirstCallInput } from "@/lib/field/run";

const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const driver: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const context = { purpose: "test: a first call from the tablet", route: "/field/sync" };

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

const WORDS = "Nomsa Mokoena died at home in Ga-Masemola. Palesa phoned, 0820000001.";

function call(overrides: Partial<FieldFirstCallInput> = {}): FieldFirstCallInput {
  return {
    id: randomUUID(),
    kind: "FIRST_CALL",
    text: WORDS,
    happenedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    ...overrides,
  };
}

const send = (input: FieldFirstCallInput, as: Actor = owner) =>
  withActor(as, context, (dal) => dal.intakeDrafts.createFromField(input));

describe("a first call from the tablet", () => {
  it("is one draft in the office's Intake however many times it is sent, and no case", async () => {
    const cases = async () =>
      (await asOperator(TENANT_A.id, (q) => q(`SELECT count(*)::int AS n FROM "Case"`))).rows[0].n;
    const before = await cases();
    const first = call();
    assert.equal(await send(first), "stored");
    assert.equal(await send(first), "already");
    const open = await withActor(owner, context, (dal) => dal.intakeDrafts.listOpen());
    const mine = open.find((draft) => draft.id === first.id);
    assert.equal(mine?.source, "FIELD");
    assert.equal(mine?.rawText, WORDS);
    assert.equal(mine?.createdBy?.name, USER_A.name);
    assert.equal(mine?.createdAt.toISOString(), first.happenedAt, "in the order the calls came");
    assert.equal(open.filter((draft) => draft.source === "FIELD").length, 1);
    assert.equal(await cases(), before, "the tablet opens no case");
  });

  it("is one draft when two copies arrive at the same moment", async () => {
    const twice = call();
    const results = await Promise.all([send(twice), send(twice)]);
    assert.deepEqual([...results].sort(), ["already", "stored"]);
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT count(*)::int AS n FROM "IntakeDraft" WHERE "id" = $1`, [twice.id]),
    );
    assert.equal(rows[0].n, 1);
  });

  it("keeps the words of the call out of the trail", async () => {
    const taken = call();
    await send(taken);
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "meta" FROM "AuditLog" WHERE "entity" = 'IntakeDraft' AND "entityId" = $1`, [taken.id]),
    );
    assert.equal(rows.length, 1);
    assert.doesNotMatch(JSON.stringify(rows[0].meta), /Nomsa|Palesa|082/);
  });

  it("is refused to a driver, an empty call, a clock ahead, and an id already used", async () => {
    await assert.rejects(send(call(), driver), AccessDeniedError);
    await assert.rejects(send(call({ text: "   " })), { message: "Write down the call before sending it." });
    await assert.rejects(send(call({ happenedAt: new Date(Date.now() + 10 * 60_000).toISOString() })), {
      message: FIELD_REFUSALS.clockAhead,
    });
    const used = await withActor(owner, context, (dal) => dal.intakeDrafts.create({ source: "NOTE", rawText: "A note" }));
    await assert.rejects(send(call({ id: used.id })), { message: FIELD_REFUSALS.notStored });
  });

  it("names who saved an office draft too", async () => {
    const saved = await withActor(owner, context, (dal) => dal.intakeDrafts.create({ source: "WHATSAPP", rawText: "A message" }));
    assert.equal(saved.createdByUserId, USER_A.id);
  });
});

describe("the first calls the tablet carries", () => {
  it("are where each call is now, never its words, and only this person's", async () => {
    const taken = call();
    await send(taken);
    await withActor(owner, context, (dal) => dal.intakeDrafts.create({ source: "NOTE", rawText: "Not from the tablet" }));
    const run = await withActor(owner, context, (dal) => dal.collectionJobs.fieldRun());
    assert.deepEqual(run.firstCalls, [{ id: taken.id, at: taken.happenedAt, status: "OPEN", caseReference: null }]);
    assert.doesNotMatch(JSON.stringify(run), /Nomsa Mokoena died/);

    const opened = await withActor(owner, context, (dal) =>
      dal.cases.openFromFirstCall({
        reference: "A-FROM-TABLET",
        deceased: { fullName: "Nomsa Mokoena" },
        informant: { fullName: "Palesa Mokoena", phone: "0820000001", contactConsent: true, marketingConsent: false },
        collection: { collectFrom: "Home, Ga-Masemola", deliverTo: "Parlour" },
      }),
    );
    await withActor(owner, context, (dal) => dal.intakeDrafts.markAccepted(taken.id, opened.id));
    const after = await withActor(owner, context, (dal) => dal.collectionJobs.fieldRun());
    assert.equal(after.firstCalls?.[0].status, "ACCEPTED");
    assert.equal(after.firstCalls?.[0].caseReference, "A-FROM-TABLET");
  });

  it("are not carried by a driver", async () => {
    const run = await withActor(driver, context, (dal) => dal.collectionJobs.fieldRun());
    assert.equal(run.firstCalls, null);
  });
});
