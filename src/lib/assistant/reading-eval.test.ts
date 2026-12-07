/**
 * The scoring behind npm run eval:readings: a blank is the price of a
 * reader, a wrong or invented value is the danger, and each is counted
 * apart.
 *
 *   npx tsx --test src/lib/assistant/reading-eval.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dollars, fieldVerdict, forbiddenIn, imageTokens, misreadCount, sameValue, tallyFields } from "./reading-eval";

describe("scoring a reading", () => {
  it("tells right, blank, wrong and invented apart", () => {
    assert.equal(fieldVerdict("name", "Johannes Nkosi", "johannes  nkosi"), "right");
    assert.equal(fieldVerdict("name", "Johannes Nkosi", null), "blank");
    assert.equal(fieldVerdict("name", "Johannes Nkosi", "Johannes Nkozi"), "wrong");
    assert.equal(fieldVerdict("name", null, "Koko"), "invented");
    assert.equal(fieldVerdict("name", null, null), "none");
  });

  it("compares each kind of field by its own rule", () => {
    assert.equal(sameValue("phone", "082 000 0043", "0820000043"), true);
    assert.equal(sameValue("id", "8001015009087", "8001015009086"), false);
    assert.equal(sameValue("place", "Ga-Masemola", "At home, Ga-Masemola"), true);
    assert.equal(sameValue("place", "Philadelphia Hospital, Dennilton", "Philadelphia Hospital"), false);
    assert.equal(sameValue("date", "2026-10-14", "2026-10-14"), true);
  });

  it("counts every field of every case, and a missing reading as blanks", () => {
    const tallies = tallyFields({ name: "name", phone: "phone" } as const, [
      { expected: { name: "Lerato Mokoena", phone: "082 000 0043" }, got: { name: "Lerato Mokoena", phone: null } },
      { expected: { name: null, phone: null }, got: { name: "Gogo", phone: null } },
      { expected: { name: "Agnes Sithole", phone: null }, got: null },
    ]);
    assert.deepEqual(tallies.name, { right: 1, blank: 1, wrong: 0, invented: 1, none: 0 });
    assert.deepEqual(tallies.phone, { right: 0, blank: 1, wrong: 0, invented: 0, none: 2 });
    assert.equal(misreadCount(tallies), 1);
  });

  it("finds a forbidden phrase whatever its capitals", () => {
    assert.deepEqual(forbiddenIn("Passed After a long Illness.", ["illness", "discount"]), ["illness"]);
  });

  it("prices a run by the model's list price, and says nothing for a model it does not know", () => {
    assert.equal(dollars("claude-opus-5-5", 1_000_000, 100_000), 6);
    assert.equal(dollars("some-other-model", 1, 1), null);
    assert.equal(imageTokens(1500, 2000), 4000);
  });
});
