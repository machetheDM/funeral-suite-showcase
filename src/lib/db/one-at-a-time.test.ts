/**
 * A transaction's queries reach the database driver one at a time.
 *
 * The last test needs the database, and needs this file to itself: the
 * driver warns once per process, and `npm test` gives each file its own.
 *
 *   npx tsx --test src/lib/db/one-at-a-time.test.ts
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { oneAtATime } from "./one-at-a-time";
import { withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { TENANT_A, USER_A, CASE_A, seedTwoTenants, clearFixtures, closeAdminPool } from "./test-support";

// Registered before anything touches the driver, so nothing is missed.
const driverWarnings: string[] = [];
process.on("warning", (warning) => {
  if (warning.name === "DeprecationWarning") driverWarnings.push(warning.message);
});

/** A stand-in transaction that notices when two queries overlap. */
function fakeTransaction() {
  const log: string[] = [];
  let running = 0;
  let mostAtOnce = 0;

  async function run(label: string, fails: boolean): Promise<string> {
    running += 1;
    mostAtOnce = Math.max(mostAtOnce, running);
    log.push(`start ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    log.push(`end ${label}`);
    running -= 1;
    if (fails) throw new Error(`${label} failed`);
    return `rows for ${label}`;
  }

  return {
    log,
    mostAtOnce: () => mostAtOnce,
    queryRaw: (label: string) => run(label, label.startsWith("bad")),
    executeRaw: (label: string) => run(label, false),
  };
}

describe("a transaction's queries", () => {
  it("run one after another, in the order they were asked for", async () => {
    const tx = oneAtATime(fakeTransaction());

    await Promise.all([tx.queryRaw("deceased"), tx.queryRaw("informant"), tx.executeRaw("audit")]);

    assert.equal(tx.mostAtOnce(), 1);
    assert.deepEqual(tx.log, [
      "start deceased",
      "end deceased",
      "start informant",
      "end informant",
      "start audit",
      "end audit",
    ]);
  });

  it("each give their own answer back to whoever asked", async () => {
    const tx = oneAtATime(fakeTransaction());

    const [payments, documents] = await Promise.all([tx.queryRaw("payments"), tx.queryRaw("documents")]);

    assert.equal(payments, "rows for payments");
    assert.equal(documents, "rows for documents");
  });

  it("do not jam behind one that failed, and the failure reaches its own caller", async () => {
    const tx = oneAtATime(fakeTransaction());

    const [bad, good] = await Promise.allSettled([tx.queryRaw("bad claims"), tx.queryRaw("payments")]);

    assert.equal(bad.status, "rejected");
    assert.equal(good.status, "fulfilled");
    assert.equal(tx.mostAtOnce(), 1);
  });
});

describe("opening a case file", () => {
  const ownerA: Actor = {
    userId: USER_A.id,
    tenantId: TENANT_A.id,
    email: USER_A.email,
    role: "OWNER",
  };

  before(async () => {
    await seedTwoTenants();
  });

  after(async () => {
    await clearFixtures();
    await closeAdminPool();
    await disconnect();
  });

  it("draws no deprecation warning from the database driver", async () => {
    const file = await withActor(ownerA, { purpose: "open the case file", route: "/cases/[id]" }, (dal) =>
      dal.cases.byId(CASE_A),
    );
    // Warnings are handed over on a later turn of the event loop.
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.ok(file, "the case file was read");
    assert.deepEqual(driverWarnings, []);
  });
});
