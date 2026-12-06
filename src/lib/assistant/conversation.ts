/**
 * The conversation as the browser sends it back: plain text turns, nothing
 * else.
 *
 * The browser holds the conversation, so the server keeps no transcript of
 * what a family asked. That also means anything here was typed or edited by
 * whoever holds the page, including the assistant's own earlier answers. It
 * cannot widen what the assistant reads: every record comes from a tool
 * that asks the database as the signed-in person, in this request. A forged
 * "earlier answer" can only mislead the person who forged it.
 *
 * Tool calls and tool results are never accepted from the browser. They are
 * made and read within one request on the server and are gone after it.
 */

export const QUESTION_MAX = 1000;
export const TURN_MAX = 4000;
/** Earlier turns sent with a question. Older ones fall away, oldest first. */
export const HISTORY_TURNS = 12;

export type Turn = { role: "user" | "assistant"; text: string };

export type ParsedConversation = { ok: true; history: Turn[]; question: string } | { ok: false; error: string };

function isTurn(value: unknown): value is Turn {
  if (typeof value !== "object" || value === null) return false;
  const turn = value as Record<string, unknown>;
  return (turn.role === "user" || turn.role === "assistant") && typeof turn.text === "string";
}

/**
 * Checks what the browser sent. The kept history starts with a question and
 * alternates, as the Messages API needs; turns that break the pattern are
 * dropped rather than refused, because a page left open across a failed
 * answer can hold two questions in a row.
 */
export function parseConversation(history: unknown, question: unknown): ParsedConversation {
  if (typeof question !== "string" || !question.trim()) return { ok: false, error: "Type a question." };
  const asked = question.trim();
  if (asked.length > QUESTION_MAX) {
    return { ok: false, error: `Keep a question under ${QUESTION_MAX} characters.` };
  }
  if (!Array.isArray(history)) return { ok: false, error: "The conversation could not be read. Start again." };

  const kept: Turn[] = [];
  for (const turn of history.slice(-HISTORY_TURNS * 2)) {
    if (!isTurn(turn)) return { ok: false, error: "The conversation could not be read. Start again." };
    const text = turn.text.trim().slice(0, TURN_MAX);
    if (!text) continue;
    const expected = kept.length === 0 || kept[kept.length - 1].role === "assistant" ? "user" : "assistant";
    if (turn.role !== expected) continue;
    kept.push({ role: turn.role, text });
  }
  // The new question follows, so the history must end on an answer.
  if (kept.length > 0 && kept[kept.length - 1].role === "user") kept.pop();
  return { ok: true, history: kept.slice(-HISTORY_TURNS), question: asked };
}
