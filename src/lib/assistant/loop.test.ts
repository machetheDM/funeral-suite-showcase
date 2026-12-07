/**
 * The question-and-tools loop, driven by a scripted model. No network.
 *
 *   npx tsx --test src/lib/assistant/loop.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  BetaContentBlock,
  BetaMessage,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { MAX_TOOL_ROUNDS, TOOL_RESULT_MAX, requestFor, runAssistant, serialiseResult, type AssistantTool } from "./loop";

function reply(content: unknown[], stop_reason: string): BetaMessage {
  return {
    content: content as BetaContentBlock[],
    stop_reason,
    usage: { input_tokens: 100, output_tokens: 20 },
  } as unknown as BetaMessage;
}

const say = (text: string) => reply([{ type: "text", text }], "end_turn");
const call = (name: string, input: Record<string, unknown> = {}, id = `call-${name}`) =>
  reply(
    [
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "tool_use", id, name, input },
    ],
    "tool_use",
  );

function scripted(...responses: BetaMessage[]) {
  const seen: MessageCreateParamsNonStreaming[] = [];
  return {
    seen,
    callModel: async (params: MessageCreateParamsNonStreaming) => {
      // A copy, because the loop keeps adding to the same messages array.
      seen.push(structuredClone(params));
      const next = responses.shift();
      if (!next) throw new Error("The script ran out.");
      return next;
    },
  };
}

function lookup(name: string, value: unknown, log: string[] = []): AssistantTool {
  return {
    definition: { name, description: name, input_schema: { type: "object", properties: {} } },
    run: async (input) => {
      log.push(`${name}:${JSON.stringify(input)}`);
      return value;
    },
  };
}

const base = { model: "claude-opus-5-5", system: "Answer from the tools.", history: [], question: "Who is paid up?" };

describe("the assistant loop", () => {
  it("runs the tool the model asks for and answers from its result", async () => {
    const log: string[] = [];
    const model = scripted(call("book_summary"), say("12 members are paid up."));
    const outcome = await runAssistant({ ...base, ...model, tools: [lookup("book_summary", { paidUp: 12 }, log)] });

    assert.equal(outcome.kind, "ANSWER");
    if (outcome.kind === "ANSWER") assert.equal(outcome.text, "12 members are paid up.");
    assert.deepEqual(outcome.toolsUsed, ["book_summary"]);
    assert.equal(outcome.inputTokens, 200);
    assert.deepEqual(log, ["book_summary:{}"]);

    // The second request carries the first response whole, thinking block
    // included, and the result in the user turn after it.
    const second = model.seen[1].messages;
    assert.equal(second.length, 3);
    const assistantTurn = second[1].content as Array<{ type: string }>;
    assert.deepEqual(
      assistantTurn.map((block) => block.type),
      ["thinking", "tool_use"],
    );
    assert.deepEqual(second[2].content, [{ type: "tool_result", tool_use_id: "call-book_summary", content: '{"paidUp":12}' }]);
  });

  it("tells the model about a tool it does not have, and a tool that failed, without the error's text", async () => {
    const failing: AssistantTool = {
      definition: { name: "member_file", description: "", input_schema: { type: "object", properties: {} } },
      run: async () => {
        throw new Error('relation "Member" leaked SELECT * FROM secret');
      },
    };
    const model = scripted(
      reply(
        [
          { type: "tool_use", id: "a", name: "delete_member", input: {} },
          { type: "tool_use", id: "b", name: "member_file", input: {} },
        ],
        "tool_use",
      ),
      say("I could not read that file."),
    );
    const original = console.error;
    console.error = () => {};
    try {
      const outcome = await runAssistant({ ...base, ...model, tools: [failing] });
      assert.equal(outcome.kind, "ANSWER");
    } finally {
      console.error = original;
    }
    const results = model.seen[1].messages[2].content as Array<{ content: string; is_error?: boolean }>;
    assert.deepEqual(
      results.map((result) => [result.content, result.is_error]),
      [
        ["No such tool.", true],
        ["That look-up failed.", true],
      ],
    );
  });

  it("stops asking after the last round of tools and says it did not finish", async () => {
    const calls = Array.from({ length: MAX_TOOL_ROUNDS + 1 }, (_, index) => call("book_summary", {}, `c${index}`));
    const model = scripted(...calls);
    const outcome = await runAssistant({ ...base, ...model, tools: [lookup("book_summary", {})] });
    assert.equal(outcome.kind, "UNFINISHED");
    assert.equal(model.seen.length, MAX_TOOL_ROUNDS + 1);
    assert.equal(outcome.toolsUsed.length, MAX_TOOL_ROUNDS);
  });

  it("shows nothing of a declined or cut-off answer", async () => {
    const declined = await runAssistant({ ...base, ...scripted(reply([], "refusal")), tools: [] });
    assert.equal(declined.kind, "DECLINED");
    const cut = await runAssistant({
      ...base,
      ...scripted(reply([{ type: "text", text: "Thandi's cover is" }], "max_tokens")),
      tools: [],
    });
    assert.equal(cut.kind, "UNFINISHED");
  });

  it("sends the earlier turns as plain text before the new question", async () => {
    const model = scripted(say("Yes."));
    await runAssistant({
      ...base,
      ...model,
      tools: [],
      history: [
        { role: "user", text: "Is Thandi on a plan?" },
        { role: "assistant", text: "Yes, Silver." },
      ],
      question: "Is it still listed?",
    });
    assert.deepEqual(model.seen[0].messages, [
      { role: "user", content: "Is Thandi on a plan?" },
      { role: "assistant", content: "Yes, Silver." },
      { role: "user", content: "Is it still listed?" },
    ]);
  });
});

describe("the request", () => {
  it("caches the system prompt, keeps thinking adaptive and effort low", () => {
    const request = requestFor({ model: "claude-opus-5-5", system: "S", tools: [], messages: [] });
    assert.deepEqual(request.system, [{ type: "text", text: "S", cache_control: { type: "ephemeral" } }]);
    assert.deepEqual(request.thinking, { type: "adaptive" });
    assert.deepEqual(request.output_config, { effort: "low" });
  });

  it("asks for the refusal fallback only of models that take it", () => {
    const opus = requestFor({ model: "claude-opus-5-5", system: "S", tools: [], messages: [] });
    assert.equal(opus.fallbacks, "default");
    assert.deepEqual(opus.betas, ["server-side-fallback-2026-07-01"]);
    const haiku = requestFor({ model: "claude-haiku-5-5", system: "S", tools: [], messages: [] });
    assert.equal(haiku.fallbacks, undefined);
    assert.equal(haiku.betas, undefined);
  });

  it("cuts an enormous tool result short and says so", () => {
    const text = serialiseResult({ rows: "x".repeat(TOOL_RESULT_MAX * 2) });
    assert.ok(text.length < TOOL_RESULT_MAX + 100);
    assert.match(text, /cut short/);
  });
});
