import type {
  BetaContentBlock,
  BetaMessage,
  BetaMessageParam,
  BetaTool,
  BetaToolResultBlockParam,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Turn } from "./conversation";

/**
 * The question-and-tools loop both assistants share.
 *
 * The model is handed a few read-only tools and asks for what it needs; the
 * server runs each one as the signed-in person and hands back what the
 * database returned. Nothing the model says is trusted to pick whose data
 * it sees: a tool's scope is fixed when the tool is built (office-tools.ts,
 * member-tools.ts), before the model is asked anything.
 *
 * No tool writes. A model that cannot write cannot approve a claim, change a
 * premium or send a message, whatever a record it reads tells it to do
 * (docs/THREAT-MODEL.md, the language layer).
 *
 * The call to the model is passed in, so the tests drive this loop with a
 * scripted model and never reach the network.
 */

export type CallModel = (params: MessageCreateParamsNonStreaming) => Promise<BetaMessage>;

export type AssistantTool = {
  definition: BetaTool;
  run(input: Record<string, unknown>): Promise<unknown>;
};

export type AssistantOutcome =
  | { kind: "ANSWER"; text: string; toolsUsed: string[]; inputTokens: number; outputTokens: number }
  /** The model declined (stop_reason "refusal"), after any fallback model. */
  | { kind: "DECLINED"; toolsUsed: string[]; inputTokens: number; outputTokens: number }
  /** It kept asking for tools past MAX_TOOL_ROUNDS, or ran out of room. */
  | { kind: "UNFINISHED"; toolsUsed: string[]; inputTokens: number; outputTokens: number };

/** Rounds of tool calls before the loop gives up. Each round is a paid request. */
export const MAX_TOOL_ROUNDS = 6;
/** Room for one answer. A reply on a phone is a few short paragraphs. */
export const MAX_ANSWER_TOKENS = 4096;
/** What one tool result may put in front of the model, in characters. */
export const TOOL_RESULT_MAX = 30_000;

/**
 * Models that take the server-side refusal fallback. On a decline the API
 * re-runs the same request on a model chosen by the decline's category,
 * inside the same call, so a false positive does not leave the office with
 * no answer. Any other model is asked without it.
 */
const FALLBACK_MODELS = new Set(["claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"]);

/** The fallback options for a model that takes them, and none for one that does not. */
export function fallbackFor(model: string): Pick<MessageCreateParamsNonStreaming, "betas" | "fallbacks"> {
  return FALLBACK_MODELS.has(model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {};
}

export function requestFor(input: {
  model: string;
  system: string;
  tools: readonly AssistantTool[];
  messages: BetaMessageParam[];
}): MessageCreateParamsNonStreaming {
  return {
    model: input.model,
    max_tokens: MAX_ANSWER_TOKENS,
    // The system prompt and the tool list are the same on every question, so
    // they are cached: the second question in five minutes pays a tenth for them.
    system: [{ type: "text", text: input.system, cache_control: { type: "ephemeral" } }],
    tools: input.tools.map((tool) => tool.definition),
    messages: input.messages,
    // Thinking stays adaptive; effort keeps a look-up short and cheap.
    thinking: { type: "adaptive" },
    output_config: { effort: "low" },
    ...fallbackFor(input.model),
  };
}

function textOf(content: readonly BetaContentBlock[]): string {
  return content
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n")
    .trim();
}

/** A tool result as the model reads it: JSON, cut short with a note if it is enormous. */
export function serialiseResult(value: unknown): string {
  const json = JSON.stringify(value ?? null);
  if (json.length <= TOOL_RESULT_MAX) return json;
  return `${json.slice(0, TOOL_RESULT_MAX)}… [cut short: ask a narrower question]`;
}

export async function runAssistant(input: {
  callModel: CallModel;
  model: string;
  system: string;
  tools: readonly AssistantTool[];
  history: readonly Turn[];
  question: string;
}): Promise<AssistantOutcome> {
  const byName = new Map(input.tools.map((tool) => [tool.definition.name, tool]));
  const messages: BetaMessageParam[] = [
    ...input.history.map((turn) => ({ role: turn.role, content: turn.text })),
    { role: "user", content: input.question },
  ];
  const toolsUsed: string[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  const totals = () => ({ toolsUsed, inputTokens, outputTokens });

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const response = await input.callModel(
      requestFor({ model: input.model, system: input.system, tools: input.tools, messages }),
    );
    inputTokens += response.usage.input_tokens;
    outputTokens += response.usage.output_tokens;

    if (response.stop_reason === "refusal") return { kind: "DECLINED", ...totals() };
    if (response.stop_reason !== "tool_use") {
      const text = textOf(response.content);
      // A cut-off answer is not shown: half a sentence about somebody's
      // cover reads as the whole of it.
      if (!text || response.stop_reason === "max_tokens") return { kind: "UNFINISHED", ...totals() };
      return { kind: "ANSWER", text, ...totals() };
    }
    if (round === MAX_TOOL_ROUNDS) break;

    // The whole response goes back, thinking blocks included and unchanged:
    // the API refuses a tool loop whose earlier thinking was edited.
    messages.push({ role: "assistant", content: response.content });
    const results: BetaToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      const tool = byName.get(block.name);
      toolsUsed.push(block.name);
      if (!tool) {
        results.push({ type: "tool_result", tool_use_id: block.id, content: "No such tool.", is_error: true });
        continue;
      }
      try {
        const args = typeof block.input === "object" && block.input !== null ? block.input : {};
        const value = await tool.run(args as Record<string, unknown>);
        results.push({ type: "tool_result", tool_use_id: block.id, content: serialiseResult(value) });
      } catch (error) {
        // The model is told the look-up failed, not why: an error message can
        // carry a query, and the model's answer is shown to a person.
        console.error(`assistant tool ${block.name} failed`, error);
        results.push({ type: "tool_result", tool_use_id: block.id, content: "That look-up failed.", is_error: true });
      }
    }
    // Every result in one message, so the model keeps asking for several at once.
    messages.push({ role: "user", content: results });
  }
  return { kind: "UNFINISHED", ...totals() };
}
