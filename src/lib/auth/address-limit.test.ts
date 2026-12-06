/**
 * The per-address counts in front of staff sign-in, the member app's door
 * and the second step, held in the database.
 *
 *   npx tsx --test src/lib/auth/address-limit.test.ts
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { loadEnvOnce } from "@/lib/env";
import { disconnect } from "@/lib/db/client";
import { ADDRESS_LIMIT, ADDRESS_WINDOW_MS, addressKey, allowSignInFrom, connectingAddress } from "./address-limit";

const headers = (value: string | null) => ({ get: (name: string) => (name === "x-forwarded-for" ? value : null) });

/** An address no other test has used, so counts never leak between tests. */
const fresh = () => `198.51.100.${randomUUID()}`;

after(async () => {
  await disconnect();
});

describe("the address sign-in is counted against", () => {
  it("is the last one the host's proxy added, not the first one the sender wrote", () => {
    assert.equal(connectingAddress(headers("1.1.1.1, 2.2.2.2, 41.13.5.9")), "41.13.5.9");
    assert.equal(connectingAddress(headers("41.13.5.9")), "41.13.5.9");
  });

  it("is one shared name when there is no proxy, so a local start is still counted", () => {
    assert.equal(connectingAddress(headers(null)), "direct");
    assert.equal(connectingAddress(headers(" , ")), "direct");
  });

  it("is stored as a keyed hash that never contains the address itself", () => {
    const key = addressKey("41.13.5.9");
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(key.includes("41.13.5.9"), false);
    assert.equal(addressKey("41.13.5.9"), key, "the same address is counted as the same");
    assert.notEqual(addressKey("41.13.5.10"), key);
  });
});

describe("counting sign-in attempts by address", () => {
  it("refuses the attempt after the limit, from that address only", async () => {
    const one = fresh();
    const now = new Date();
    for (let n = 0; n < ADDRESS_LIMIT; n += 1) assert.equal(await allowSignInFrom("staff", one, now), true);
    assert.equal(await allowSignInFrom("staff", one, now), false);
    assert.equal(await allowSignInFrom("staff", fresh(), now), true);
  });

  it("lets the address back in once the window has passed, however often it tried while refused", async () => {
    const address = fresh();
    const start = Date.now() - ADDRESS_WINDOW_MS;
    for (const offset of [0, 1, 2]) await allowSignInFrom("staff", address, new Date(start + offset), 3);
    // Tried again and again while refused. If these counted, the address
    // would never get back in.
    for (let at = 10; at < ADDRESS_WINDOW_MS; at += 60_000) {
      assert.equal(await allowSignInFrom("staff", address, new Date(start + at), 3), false);
    }
    assert.equal(await allowSignInFrom("staff", address, new Date(start + ADDRESS_WINDOW_MS + 3), 3), true);
  });

  it("counts a sliding window, not a fixed one that resets on the quarter hour", async () => {
    const address = fresh();
    const start = Date.now() - ADDRESS_WINDOW_MS;
    await allowSignInFrom("staff", address, new Date(start), 2);
    await allowSignInFrom("staff", address, new Date(start + ADDRESS_WINDOW_MS - 1), 2);
    assert.equal(await allowSignInFrom("staff", address, new Date(start + ADDRESS_WINDOW_MS - 1), 2), false);
    // The first attempt has left the window and the second has not: one
    // more, and no more.
    assert.equal(await allowSignInFrom("staff", address, new Date(start + ADDRESS_WINDOW_MS + 1), 2), true);
    assert.equal(await allowSignInFrom("staff", address, new Date(start + ADDRESS_WINDOW_MS + 2), 2), false);
  });

  it("lets through no more than the limit when thirty-five attempts arrive at once", async () => {
    const address = fresh();
    const now = new Date();
    const answers = await Promise.all(
      Array.from({ length: ADDRESS_LIMIT + 5 }, () => allowSignInFrom("staff", address, now)),
    );
    assert.equal(answers.filter(Boolean).length, ADDRESS_LIMIT);
  });

  it("is one count across every replica, because a second connection sees the first one's attempts", async () => {
    // Two separate pools stand in for two replicas: the count is the
    // database's, so what one wrote the other reads.
    const address = fresh();
    const now = new Date();
    for (let n = 0; n < ADDRESS_LIMIT; n += 1) await allowSignInFrom("staff", address, now);
    loadEnvOnce();
    const other = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const { rows } = await other.query(
        `SELECT count(*)::int AS n FROM "SignInAttempt" WHERE "door" = 'staff' AND "addressKey" = $1`,
        [addressKey(address)],
      );
      assert.equal(rows[0].n, ADDRESS_LIMIT);
    } finally {
      await other.end();
    }
    assert.equal(await allowSignInFrom("staff", address, now), false);
  });

  it("forgets every address's attempts once they are older than the window", async () => {
    const address = fresh();
    const long = new Date(Date.now() - 2 * ADDRESS_WINDOW_MS);
    await allowSignInFrom("member", address, long);
    await allowSignInFrom("staff", fresh(), new Date());
    loadEnvOnce();
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM "SignInAttempt" WHERE "addressKey" = $1`, [
        addressKey(address),
      ]);
      assert.equal(rows[0].n, 0);
    } finally {
      await pool.end();
    }
  });
});

describe("the members' count, the staff count and the second step's count", () => {
  it("are kept apart, so members setting up phones at the counter never lock the office's staff out", async () => {
    const office = fresh();
    const now = new Date();
    for (let n = 0; n < ADDRESS_LIMIT; n += 1) await allowSignInFrom("member", office, now);
    assert.equal(await allowSignInFrom("member", office, now), false, "the members' tries are used up");
    assert.equal(await allowSignInFrom("staff", office, now), true, "staff on the same connection still sign in");
    assert.equal(await allowSignInFrom("second-step", office, now), true, "and the second step has its own");
  });
});

describe("the table that holds the count", () => {
  it("refuses an address written in the clear, so only a hash is ever kept", async () => {
    loadEnvOnce();
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      await assert.rejects(
        pool.query(`INSERT INTO "SignInAttempt" ("door", "addressKey") VALUES ('staff', '41.13.5.9')`),
        /SignInAttempt_address_is_a_hash/,
      );
    } finally {
      await pool.end();
    }
  });
});
