/**
 * Whether the language layer is switched on, and which model it asks.
 *
 * The key is read on the server only. It is never in a NEXT_PUBLIC_ variable
 * and never reaches a page: the browser sends a question to a server action,
 * and the server action calls the model. A key in the browser would be a key
 * anybody with the app open could spend.
 *
 * With no key the assistant pages say so and everything else runs as it
 * did. AGENTS.md: if the model provider is down, the business still runs.
 */

/** The environment the settings are read from: process.env, or a test's own. */
export type AssistantEnv = Readonly<Record<string, string | undefined>>;

/** The default model. ASSISTANT_MODEL changes it without a release. */
export const DEFAULT_ASSISTANT_MODEL = "claude-opus-5-5";

/**
 * Questions a parlour's office may ask in one parlour day, and one member
 * on their own phone. Counted from the audit trail (usage.ts), so a restart
 * or a second replica does not reset them. They bound the bill as much as
 * the misuse: the hosting budget is about R300 a month (AGENTS.md).
 */
export const DEFAULT_OFFICE_DAILY_LIMIT = 100;
export const DEFAULT_MEMBER_DAILY_LIMIT = 10;
/**
 * A member of a demonstration or trial parlour: somebody being shown the
 * app, or a prospect trying it, whose questions the founders pay for before
 * anybody pays them. Five a day is enough to see what it does (6 December
 * 2026). ASSISTANT_DEMO_MEMBER_DAILY_LIMIT changes it without a release; it
 * never lifts a demo member above the ordinary member limit.
 */
export const DEFAULT_DEMO_MEMBER_DAILY_LIMIT = 5;

export function assistantConnected(env: AssistantEnv = process.env): boolean {
  return Boolean(env.ANTHROPIC_API_KEY?.trim());
}

export function assistantModel(env: AssistantEnv = process.env): string {
  return env.ASSISTANT_MODEL?.trim() || DEFAULT_ASSISTANT_MODEL;
}

/**
 * The free model a showcase or trial parlour's members are answered on,
 * through GEMINI_API_KEY (gemini.ts says why only there). Chosen on a free
 * key on 6 December 2026: it answered a tool call in about a second, where
 * gemini-3.5-flash took 13 to 18 seconds and gemini-3.8-flash did not answer
 * in 40, and it scored 27 of 33 on the member evaluation
 * (evals/member-assistant/results/2026-12-06-gemini-gemini-3.5-flash-lite.json).
 * A member waits on a phone, so speed decided it. ASSISTANT_DEMO_MODEL
 * changes it without a release: Google renames its models often.
 */
export const DEFAULT_DEMO_ASSISTANT_MODEL = "gemini-3.5-flash-lite";

export type MemberModel = { provider: "anthropic" | "gemini"; model: string };

/**
 * Which model answers a member, or null when none may.
 *
 * A showcase or trial parlour holds only made-up people, so its members go
 * to Gemini's free tier when GEMINI_API_KEY is set, even if a Claude key is
 * set too: a demonstration should not spend money. A LIVE parlour, or one
 * whose kind is unknown, never goes to Gemini: its members are real, and a
 * free tier may keep what it is sent. It is answered on Claude or not at
 * all (and, on Claude, only once a model is cleared: member-clearance.ts).
 */
export function memberModelFor(
  kind: MemberParlourKind | null,
  env: AssistantEnv = process.env,
): MemberModel | null {
  const madeUp = kind === "DEMO" || kind === "TRIAL";
  if (madeUp && env.GEMINI_API_KEY?.trim()) {
    return { provider: "gemini", model: env.ASSISTANT_DEMO_MODEL?.trim() || DEFAULT_DEMO_ASSISTANT_MODEL };
  }
  if (assistantConnected(env)) return { provider: "anthropic", model: assistantModel(env) };
  return null;
}

/** Whether a member of this parlour is offered "Ask a question" at all. */
export function memberAssistantAvailable(kind: MemberParlourKind | null, env: AssistantEnv = process.env): boolean {
  return memberModelFor(kind, env) !== null;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function officeDailyLimit(env: AssistantEnv = process.env): number {
  return positiveInt(env.ASSISTANT_OFFICE_DAILY_LIMIT, DEFAULT_OFFICE_DAILY_LIMIT);
}

/** Which kind of parlour a member belongs to (Tenant.kind). */
export type MemberParlourKind = "LIVE" | "DEMO" | "TRIAL";

export function memberDailyLimit(env: AssistantEnv = process.env, kind: MemberParlourKind | null = "LIVE"): number {
  const ordinary = positiveInt(env.ASSISTANT_MEMBER_DAILY_LIMIT, DEFAULT_MEMBER_DAILY_LIMIT);
  if (kind === "LIVE") return ordinary;
  // An unknown kind is held to the smaller limit, not the larger.
  return Math.min(ordinary, positiveInt(env.ASSISTANT_DEMO_MEMBER_DAILY_LIMIT, DEFAULT_DEMO_MEMBER_DAILY_LIMIT));
}
