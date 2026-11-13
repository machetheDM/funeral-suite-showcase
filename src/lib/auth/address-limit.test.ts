/**
 * The per-address counts in front of staff sign-in and the member app's door.
 *
 *   npx tsx --test src/lib/auth/address-limit.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADDRESS_LIMIT, ADDRESS_WINDOW_MS, AddressLimit, connectingAddress, memberSignInLimit, staffSignInLimit } from "./address-limit";

const headers = (value: string | null) => ({ get: (name: string) => (name === "x-forwarded-for" ? value : null) });

describe("the address sign-in is counted against", () => {
  it("is the last one the host's proxy added, not the first one the sender wrote", () => {
    assert.equal(connectingAddress(headers("1.1.1.1, 2.2.2.2, 41.13.5.9")), "41.13.5.9");
    assert.equal(connectingAddress(headers("41.13.5.9")), "41.13.5.9");
  });

  it("is one shared name when there is no proxy, so a local start is still counted", () => {
    assert.equal(connectingAddress(headers(null)), "direct");
    assert.equal(connectingAddress(headers(" , ")), "direct");
  });
});

describe("counting sign-in attempts by address", () => {
  it("refuses the attempt after the limit, from that address only", () => {
    const limit = new AddressLimit();
    for (let n = 0; n < ADDRESS_LIMIT; n += 1) assert.equal(limit.allow("41.13.5.9", 1_000 + n), true);
    assert.equal(limit.allow("41.13.5.9", 2_000), false);
    assert.equal(limit.allow("41.13.5.10", 2_000), true);
  });

  it("lets the address back in once the window has passed, however often it tried while refused", () => {
    const limit = new AddressLimit(3, 60_000);
    for (const at of [0, 1, 2]) limit.allow("a", at);
    // Tried again and again while refused. If these counted, the address
    // would never get back in.
    for (let at = 10; at < 60_000; at += 5_000) assert.equal(limit.allow("a", at), false);
    assert.equal(limit.allow("a", 60_003), true);
  });

  it("counts a sliding window, not a fixed one that resets on the quarter hour", () => {
    const limit = new AddressLimit(2, ADDRESS_WINDOW_MS);
    limit.allow("a", 0);
    limit.allow("a", ADDRESS_WINDOW_MS - 1);
    assert.equal(limit.allow("a", ADDRESS_WINDOW_MS - 1), false);
    // The first attempt has left the window and the second has not: one
    // more, and no more.
    assert.equal(limit.allow("a", ADDRESS_WINDOW_MS + 1), true);
    assert.equal(limit.allow("a", ADDRESS_WINDOW_MS + 2), false);
  });

  it("forgets the least recently tried address when it holds too many, and never more than it may keep", () => {
    const limit = new AddressLimit(2, 60_000, 3);
    limit.allow("a", 0);
    limit.allow("a", 1);
    limit.allow("b", 2);
    limit.allow("c", 3);
    limit.allow("a", 4); // refused, and a is still the one being counted
    limit.allow("d", 5);
    assert.equal(limit.size, 3);
    assert.equal(limit.allow("a", 6), false, "a, refused a moment ago, is still held");
  });
});

describe("the members' count and the staff count", () => {
  it("are kept apart, so members setting up phones at the counter never lock the office's staff out", () => {
    const office = "203.0.113.77";
    const at = 5_000_000;
    for (let n = 0; n < ADDRESS_LIMIT; n += 1) memberSignInLimit.allow(office, at + n);
    assert.equal(memberSignInLimit.allow(office, at + ADDRESS_LIMIT), false, "the members' tries are used up");
    assert.equal(staffSignInLimit.allow(office, at + ADDRESS_LIMIT), true, "staff on the same connection still sign in");
  });
});
