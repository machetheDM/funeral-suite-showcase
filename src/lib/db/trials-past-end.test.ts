/**
 * The daily reminder that a trial is due to be ended asks one question
 * across parlours (migration 20261111120000). It answers with ids and end
 * dates of trials whose end date has passed, and nothing else.
 *
 *   npx tsx --test src/lib/db/trials-past-end.test.ts
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { addParlourDays, parlourDayOf } from "@/lib/parlour-time";
import { trialsPastEnd } from "@/lib/trial/past-end";
import { disconnect } from "./client";
import {
  appPool,
  asMember,
  asOperator,
  clearFixtures,
  closeAdminPool,
  MEMBER_T,
  seedTrialFixture,
  seedTwoTenants,
  TENANT_T,
} from "./test-support";

let app: Pool;
const today = () => parlourDayOf(new Date());
const ask = () => trialsPastEnd((sql, params) => app.query(sql, params));

async function endsOn(day: string): Promise<void> {
  await asOperator(TENANT_T.id, (q) => q(`UPDATE "Tenant" SET "trialEndsOn" = $1 WHERE "id" = $2`, [day, TENANT_T.id]));
}

before(() => {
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

describe("which trials are past their end date", () => {
  it("names a trial the day after its end date, by id and end date only", async () => {
    const yesterday = addParlourDays(today(), -1);
    await endsOn(yesterday);
    const rows = await app.query(`SELECT * FROM app_lookup_trials_past_end('x')`);
    // Exactly two columns: nothing that names the parlour or anybody in it.
    assert.deepEqual(
      rows.fields.map((field) => field.name),
      ["id", "endsOn"],
    );
    assert.deepEqual(await ask(), [{ id: TENANT_T.id, endsOn: yesterday }]);
  });

  it("does not name a trial on its last day, or one still running", async () => {
    await endsOn(today());
    assert.deepEqual(await ask(), []);
    await endsOn(addParlourDays(today(), 10));
    assert.deepEqual(await ask(), []);
  });

  it("cannot be asked about a day of the caller's choosing", async () => {
    // A trial ending in ten days, asked as if it were a year from now: the
    // database reads its own clock and ignores the argument.
    await endsOn(addParlourDays(today(), 10));
    const rows = await app.query(`SELECT * FROM app_lookup_trials_past_end($1)`, [addParlourDays(today(), 365)]);
    assert.equal(rows.rowCount, 0);
  });

  it("never names a live parlour", async () => {
    // seedTwoTenants made two live parlours; with the trial running, nothing.
    await endsOn(addParlourDays(today(), 10));
    assert.deepEqual(await ask(), []);
  });

  it("is not open to a member's phone", async () => {
    await assert.rejects(
      asMember(app, TENANT_T.id, MEMBER_T, (q) => q(`SELECT * FROM app_lookup_trials_past_end('x')`)),
      (error: unknown) => (error as { code?: string }).code === "42501",
    );
  });
});
