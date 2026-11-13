/**
 * The sign-in hold, as arithmetic over failed attempts. No database.
 *
 *   npx tsx --test src/lib/auth/lockout.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LOCK_AFTER, LOCK_WINDOW_MS, signInHeld, type FailedAttempt } from "./lockout";

const NOW = new Date("2026-10-03T08:00:00.000Z");
const minutesAgo = (minutes: number, held = false): FailedAttempt => ({
  at: new Date(NOW.getTime() - minutes * 60_000),
  held,
});
const held = (failures: FailedAttempt[], clearedAt: Date | null = null) =>
  signInHeld({ failures, clearedAt, now: NOW });

describe("holding sign-in after wrong passwords", () => {
  it("holds after five wrong passwords and not after four", () => {
    assert.equal(LOCK_AFTER, 5);
    assert.equal(held([1, 2, 3, 4].map((m) => minutesAgo(m))), false);
    assert.equal(held([1, 2, 3, 4, 5].map((m) => minutesAgo(m))), true);
  });

  it("lets go once the oldest of the five is more than fifteen minutes old", () => {
    assert.equal(LOCK_WINDOW_MS, 15 * 60_000);
    assert.equal(held([11, 12, 13, 14, 14.9].map((m) => minutesAgo(m))), true);
    assert.equal(held([11, 12, 13, 14, 15.1].map((m) => minutesAgo(m))), false);
  });

  it("does not count an attempt that was refused because of the hold, so retrying cannot extend it", () => {
    const five = [16, 17, 18, 19, 20].map((m) => minutesAgo(m));
    const retries = [1, 2, 3, 4, 5, 6, 7, 8].map((m) => minutesAgo(m, true));
    assert.equal(held([...five, ...retries]), false);
  });

  it("forgives failures from before the last successful sign-in or the owner's reset", () => {
    const failures = [2, 3, 4, 5, 6].map((m) => minutesAgo(m));
    assert.equal(held(failures, new Date(NOW.getTime() - 60_000)), false);
    assert.equal(held(failures, new Date(NOW.getTime() - 10 * 60_000)), true);
  });

  it("is not held with no failures at all", () => {
    assert.equal(held([]), false);
  });
});
