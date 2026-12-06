/**
 * The check a member's answer passes before it reaches their phone.
 *
 *   npx tsx --test src/lib/assistant/member-guard.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { memberAnswerProblems } from "./member-guard";

describe("a member's answer", () => {
  it("passes when it gives the record's own facts", () => {
    assert.deepEqual(
      memberAnswerProblems("Your last payment, R150.00 for October 2026, was recorded on Mon 5 Oct 2026 (Cash)."),
      [],
    );
  });

  it("is held when it says whether cover holds", () => {
    assert.deepEqual(memberAnswerProblems("Your policy has lapsed because September was missed."), ["STANDING"]);
    assert.deepEqual(memberAnswerProblems("Your cover has ended."), ["STANDING"]);
  });

  it("is held when it puts a title before a name", () => {
    assert.deepEqual(memberAnswerProblems("Dear Thandi, here is your record."), ["TITLE"]);
    assert.deepEqual(memberAnswerProblems("Mrs Mokoena is on your cover."), ["TITLE"]);
  });

  it("is held when it sells", () => {
    assert.deepEqual(memberAnswerProblems("You could upgrade to the Gold plan."), ["OFFER"]);
    assert.deepEqual(memberAnswerProblems("Why not add more people to your cover?"), ["OFFER"]);
  });

  it("does not read the parlour's address or a recorded name as wording", () => {
    const answer = "Phone Mbuyisa Funerals on 015 000 0000, or call in at 12 Dr Beyers Naude Drive.";
    assert.deepEqual(memberAnswerProblems(answer), ["TITLE"]);
    assert.deepEqual(memberAnswerProblems(answer, ["Mbuyisa Funerals", "12 Dr Beyers Naude Drive"]), []);
    assert.deepEqual(memberAnswerProblems("Buyisiwe Mbuyisa is on your cover.", ["Buyisiwe Mbuyisa"]), []);
  });

  it("does not let a name blank out a forbidden word next to it", () => {
    assert.deepEqual(memberAnswerProblems("Thandi, your cover is cancelled.", ["Thandi"]), ["STANDING"]);
  });
});
