/**
 * The names read from a message waiting in Intake, against a real
 * database with two parlours and a scripted model. The model is sent the
 * draft as a person saved it, from their own parlour only, and the trail
 * keeps who sent it and never its words.
 *
 *   npx tsx --test src/lib/db/message-reading.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type {
  BetaContentBlock,
  BetaMessage,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  MESSAGE_DRAFT_GONE,
  MESSAGE_NOT_A_DEATH,
  MESSAGE_ROLE_REFUSED,
  MESSAGE_TOOL,
  readDraftAsOffice,
} from "@/lib/assistant/read-message";
import { ASSISTANT_ENTITY } from "@/lib/assistant/usage";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { withActor } from "./dal";
import { DRIVER_A, TENANT_A, TENANT_B, USER_A, USER_B, asOperator, clearFixtures, closeAdminPool, seedTwoTenants } from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const switchedOn = { ANTHROPIC_API_KEY: "test-key-never-sent" };

const MESSAGE_A = "[23:52, 27/10/2026] Nomsa Nkosi: Good evening. My father Johannes Nkosi passed away at Philadelphia Hospital tonight. Please come. 082 000 0043";
const MESSAGE_B = "Parlour B's own message about Kagiso.";

function answers(value: unknown): BetaMessage {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }] as unknown as BetaContentBlock[],
    stop_reason: "end_turn",
    usage: { input_tokens: 700, output_tokens: 90 },
  } as unknown as BetaMessage;
}
const READ = {
  message: "death_reported",
  deceased_name: "Johannes Nkosi",
  informant_name: "Nomsa Nkosi",
  phone: "082 000 0043",
  collect_from: "Philadelphia Hospital",
};

function scripted(...responses: BetaMessage[]) {
  const seen: MessageCreateParamsNonStreaming[] = [];
  return {
    seen,
    callModel: async (params: MessageCreateParamsNonStreaming) => {
      seen.push(structuredClone(params));
      const next = responses.shift();
      if (!next) throw new Error("The script ran out.");
      return next;
    },
  };
}

async function draftIn(actor: Actor, rawText: string): Promise<string> {
  const draft = await withActor(actor, { purpose: "test: save a draft", route: "/intake" }, (dal) =>
    dal.intakeDrafts.create({ source: "WHATSAPP", rawText }),
  );
  return draft.id;
}

type AuditRow = { actorId: string | null; action: string; entity: string; entityId: string | null; purpose: string; meta: unknown };
async function rows(tenantId: string): Promise<AuditRow[]> {
  return asOperator(tenantId, async (q) =>
    (
      await q(
        `SELECT "actorId", action::text AS action, entity, "entityId", purpose, meta FROM "AuditLog"
          WHERE "tenantId" = $1 AND (entity = $2 OR (entity = 'IntakeDraft' AND action = 'READ')) ORDER BY at`,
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

describe("reading the names from a waiting message", () => {
  it("sends the draft as it was saved and offers the names, checked", async () => {
    const id = await draftIn(ownerA, MESSAGE_A);
    const model = scripted(answers(READ));
    const result = await readDraftAsOffice(ownerA, id, { callModel: model.callModel, env: switchedOn });
    assert.deepEqual(result, {
      ok: true,
      reading: {
        deceasedName: "Johannes Nkosi",
        informantName: "Nomsa Nkosi",
        phone: "082 000 0043",
        collectFrom: "Philadelphia Hospital",
        setAside: [],
      },
    });
    assert.match(String(model.seen[0].messages[0].content), new RegExp(MESSAGE_A.replace(/[[\]().]/g, "\\$&")));
  });

  it("records the read of the draft and one row for the reading, and neither holds the message", async () => {
    const id = await draftIn(ownerA, MESSAGE_A);
    await readDraftAsOffice(ownerA, id, { callModel: scripted(answers(READ)).callModel, env: switchedOn });
    const trail = await rows(TENANT_A.id);
    assert.deepEqual(
      trail.map((row) => [row.action, row.entity]),
      [
        ["READ", "IntakeDraft"],
        ["CREATE", ASSISTANT_ENTITY],
      ],
    );
    assert.equal(trail[0].entityId, id);
    assert.match(trail[1].purpose, /waiting message to the model provider/);
    assert.equal((trail[1].meta as { tools: string }).tools, MESSAGE_TOOL);
    assert.doesNotMatch(JSON.stringify(trail), /Johannes|Nomsa|082 000 0043|Philadelphia/);
  });

  it("finds nothing under another parlour's draft id, and asks the model nothing", async () => {
    const theirs = await draftIn(ownerB, MESSAGE_B);
    const model = scripted();
    assert.deepEqual(await readDraftAsOffice(ownerA, theirs, { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: MESSAGE_DRAFT_GONE,
    });
    assert.equal(model.seen.length, 0);
    assert.deepEqual(await rows(TENANT_B.id), []);
  });

  it("refuses a draft that is no longer waiting, and a driver, before the model is asked", async () => {
    const id = await draftIn(ownerA, MESSAGE_A);
    await withActor(ownerA, { purpose: "test: set aside", route: "/intake" }, (dal) => dal.intakeDrafts.discard(id));
    const model = scripted();
    assert.deepEqual(await readDraftAsOffice(ownerA, id, { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: MESSAGE_DRAFT_GONE,
    });
    assert.deepEqual(await readDraftAsOffice(driverA, id, { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: MESSAGE_ROLE_REFUSED,
    });
    assert.deepEqual(await readDraftAsOffice(ownerA, "not-an-id", { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: MESSAGE_DRAFT_GONE,
    });
    assert.equal(model.seen.length, 0);
  });

  it("fills nothing from a message that does not report a death", async () => {
    const id = await draftIn(ownerA, "How much is the family plan for six people?");
    const model = scripted(
      answers({ message: "something_else", deceased_name: null, informant_name: null, phone: null, collect_from: null }),
    );
    assert.deepEqual(await readDraftAsOffice(ownerA, id, { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: MESSAGE_NOT_A_DEATH,
    });
  });
});
