/**
 * A first draft of a tribute, against a real database with two parlours
 * and a scripted model. The model is sent the deceased's name from the
 * case and what the family said, and nothing else; a draft that breaks a
 * rule is never returned, and the trail says which rule.
 *
 *   npx tsx --test src/lib/db/tribute-drafting.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type {
  BetaContentBlock,
  BetaMessage,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { ASSISTANT_ENTITY } from "@/lib/assistant/usage";
import {
  TRIBUTE_CASE_GONE,
  TRIBUTE_FACTS_SHORT,
  TRIBUTE_ROLE_REFUSED,
  TRIBUTE_TOO_LITTLE,
  TRIBUTE_TOOL,
  draftTributeAsOffice,
  heldSentence,
} from "@/lib/assistant/write-tribute";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { withActor } from "./dal";
import { CASE_A, CASE_B, DECEASED_A, DRIVER_A, TENANT_A, TENANT_B, USER_A, asOperator, clearFixtures, closeAdminPool, seedTwoTenants } from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const switchedOn = { ANTHROPIC_API_KEY: "test-key-never-sent" };
const FAMILY = "Nomsa Mokoena sang in the choir at Ga-Masemola for 40 years and kept a garden of aloes. Leaves two sons.";

function drafts(...texts: Array<string | null>) {
  const seen: MessageCreateParamsNonStreaming[] = [];
  return {
    seen,
    callModel: async (params: MessageCreateParamsNonStreaming) => {
      seen.push(structuredClone(params));
      if (texts.length === 0) throw new Error("The script ran out.");
      return {
        content: [{ type: "text", text: JSON.stringify({ draft: texts.shift() }) }] as unknown as BetaContentBlock[],
        stop_reason: "end_turn",
        usage: { input_tokens: 900, output_tokens: 400 },
      } as unknown as BetaMessage;
    },
  };
}

type AuditRow = { action: string; entity: string; entityId: string | null; route: string | null; meta: Record<string, unknown> };
async function trail(tenantId: string): Promise<AuditRow[]> {
  return asOperator(tenantId, async (q) =>
    (
      await q(
        `SELECT action::text AS action, entity, "entityId", route, meta FROM "AuditLog"
          WHERE "tenantId" = $1 AND entity IN ($2, 'Deceased', 'TributeDraft') ORDER BY at`,
        [tenantId, ASSISTANT_ENTITY],
      )
    ).rows as AuditRow[],
  );
}

before(async () => {
  await seedTwoTenants();
});
beforeEach(async () => {
  await seedTwoTenants();
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("a first draft of a tribute", () => {
  it("is written from the name on the case and the family's words, and saves nothing", async () => {
    const draft = "Nomsa Mokoena sang in the choir at Ga-Masemola for 40 years, and kept a garden of aloes. Nomsa Mokoena leaves two sons.";
    const model = drafts(draft);
    assert.deepEqual(await draftTributeAsOffice(ownerA, CASE_A, FAMILY, { callModel: model.callModel, env: switchedOn }), {
      ok: true,
      draft,
    });
    const sent = String(model.seen[0].messages[0].content);
    assert.match(sent, /as the family gave it: Nomsa Mokoena\n/);
    assert.match(sent, /<family>\nNomsa Mokoena sang/);
    const rows = await trail(TENANT_A.id);
    assert.deepEqual(
      rows.map((row) => [row.action, row.entity]),
      [
        ["READ", "Deceased"],
        ["CREATE", ASSISTANT_ENTITY],
      ],
    );
    assert.equal(rows[0].entityId, DECEASED_A);
    assert.equal(rows[1].route, `/cases/${CASE_A}`);
    assert.equal(rows[1].meta.tools, TRIBUTE_TOOL);
    assert.doesNotMatch(JSON.stringify(rows), /choir|aloes/);
    const saved = await withActor(ownerA, { purpose: "test: read the tribute", route: "/test" }, (dal) => dal.tributes.latest(CASE_A));
    assert.equal(saved, null);
  });

  it("never returns a draft that gives the deceased a pronoun the family did not, and records why it was held", async () => {
    const model = drafts("Nomsa Mokoena sang in the choir for 40 years. She kept a garden of aloes.");
    const result = await draftTributeAsOffice(ownerA, CASE_A, FAMILY, { callModel: model.callModel, env: switchedOn });
    assert.deepEqual(result, { ok: false, error: heldSentence(["pronoun"]) });
    const asked = (await trail(TENANT_A.id)).filter((row) => row.entity === ASSISTANT_ENTITY);
    assert.equal(asked[0].meta.outcome, "WITHHELD");
    assert.equal(asked[0].meta.heldFor, "pronoun");
  });

  it("names every rule a held draft broke", () => {
    assert.equal(
      heldSentence(["pronoun", "number"]),
      "The draft used he or she where the family's words did not and gave a date or a number the family did not, so it is not shown. Press again for another, or write it with the family.",
    );
  });

  it("asks for more when the family's words are too few, before and after the model", async () => {
    const model = drafts(null);
    assert.deepEqual(await draftTributeAsOffice(ownerA, CASE_A, "Loved.", { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: TRIBUTE_FACTS_SHORT,
    });
    assert.equal(model.seen.length, 0);
    assert.deepEqual(await draftTributeAsOffice(ownerA, CASE_A, FAMILY, { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: TRIBUTE_TOO_LITTLE,
    });
  });

  it("finds no case in another parlour and is refused to a driver, before the model is asked", async () => {
    const model = drafts();
    assert.deepEqual(await draftTributeAsOffice(ownerA, CASE_B, FAMILY, { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: TRIBUTE_CASE_GONE,
    });
    assert.deepEqual(await draftTributeAsOffice(driverA, CASE_A, FAMILY, { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: TRIBUTE_ROLE_REFUSED,
    });
    assert.equal(model.seen.length, 0);
    assert.deepEqual(await trail(TENANT_B.id), []);
  });
});
