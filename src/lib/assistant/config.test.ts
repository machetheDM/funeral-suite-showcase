/**
 *   npx tsx --test src/lib/assistant/config.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_DEMO_ASSISTANT_MODEL, memberAssistantAvailable, memberDailyLimit, memberModelFor } from "./config";

describe("how many questions a member may ask in a day", () => {
  it("is ten in a live parlour, and the host can change it", () => {
    assert.equal(memberDailyLimit({}, "LIVE"), 10);
    assert.equal(
      memberDailyLimit({ ASSISTANT_MEMBER_DAILY_LIMIT: "20" }, "LIVE"),
      20,
    );
  });

  it("is five in a demonstration or trial parlour, where the founders pay for every question", () => {
    assert.equal(memberDailyLimit({}, "DEMO"), 5);
    assert.equal(memberDailyLimit({}, "TRIAL"), 5);
    assert.equal(
      memberDailyLimit({ ASSISTANT_DEMO_MEMBER_DAILY_LIMIT: "3" }, "DEMO"),
      3,
    );
  });

  it("never lifts a demonstration member above the live limit, and holds an unknown parlour to the smaller one", () => {
    assert.equal(
      memberDailyLimit({ ASSISTANT_MEMBER_DAILY_LIMIT: "2" }, "DEMO"),
      2,
    );
    assert.equal(
      memberDailyLimit({ ASSISTANT_DEMO_MEMBER_DAILY_LIMIT: "50" }, "DEMO"),
      10,
    );
    assert.equal(memberDailyLimit({}, null), 5);
  });
});

describe("which model answers a member", () => {
  const free = { GEMINI_API_KEY: "free" };
  const paid = { ANTHROPIC_API_KEY: "paid" };

  it("is Gemini's free tier for a showcase or trial parlour, even when a Claude key is set", () => {
    for (const kind of ["DEMO", "TRIAL"] as const) {
      assert.deepEqual(memberModelFor(kind, free), { provider: "gemini", model: DEFAULT_DEMO_ASSISTANT_MODEL });
      assert.deepEqual(memberModelFor(kind, { ...free, ...paid }), { provider: "gemini", model: DEFAULT_DEMO_ASSISTANT_MODEL });
    }
    assert.deepEqual(memberModelFor("DEMO", { ...free, ASSISTANT_DEMO_MODEL: "gemini-x" }), { provider: "gemini", model: "gemini-x" });
  });

  it("is never Gemini for a live parlour, or one whose kind is unknown: their members are real", () => {
    assert.equal(memberModelFor("LIVE", free), null);
    assert.equal(memberModelFor(null, free), null);
    assert.equal(memberModelFor("LIVE", { ...free, ...paid })?.provider, "anthropic");
    assert.equal(memberModelFor(null, { ...free, ...paid })?.provider, "anthropic");
  });

  it("is Claude for a showcase with no free key, and nobody with no key at all", () => {
    assert.equal(memberModelFor("DEMO", paid)?.provider, "anthropic");
    assert.equal(memberModelFor("DEMO", {}), null);
    assert.equal(memberAssistantAvailable("DEMO", {}), false);
    assert.equal(memberAssistantAvailable("DEMO", free), true);
    assert.equal(memberAssistantAvailable("LIVE", free), false);
  });
});
