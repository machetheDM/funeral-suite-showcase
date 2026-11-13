/**
 * A notice of death read from a photo, against a real database with two
 * parlours and a scripted model. Who may send a photo, what it costs the
 * parlour's day, and what the trail keeps: who sent one, never what it said.
 *
 *   npx tsx --test src/lib/db/notice-reading.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type {
  BetaContentBlock,
  BetaMessage,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { NOT_CONNECTED, askAsOffice } from "@/lib/assistant/ask";
import { NOTICE_PHOTO_MAX_BYTES } from "@/lib/assistant/notice-of-death";
import {
  NOTICE_COULD_NOT_READ,
  NOTICE_DECLINED,
  NOTICE_LIMIT,
  NOTICE_NOT_A_NOTICE,
  NOTICE_NOTHING_CERTAIN,
  NOTICE_PHOTO_TOO_LARGE,
  NOTICE_PHOTO_UNREADABLE_TYPE,
  NOTICE_ROLE_REFUSED,
  NOTICE_TOOL,
  readNoticeAsOffice,
} from "@/lib/assistant/read-notice";
import { ASSISTANT_ENTITY } from "@/lib/assistant/usage";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { DRIVER_A, TENANT_A, TENANT_B, USER_A, asOperator, clearFixtures, closeAdminPool, seedTwoTenants } from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const switchedOn = { ANTHROPIC_API_KEY: "test-key-never-sent" };
const NOW = new Date("2026-10-28T08:00:00.000Z");

/** The first bytes of a JPEG and a little more: enough for the type check, and never decoded. */
const PHOTO = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

const NOTICE = {
  document: "notice_of_death",
  forenames: "THABO",
  surname: "NKOSI",
  id_number: "8001015009087",
  date_of_death: "2026-10-27",
  place_of_death: "Philadelphia Hospital, Dennilton",
};

function reply(content: unknown[], stop_reason: string): BetaMessage {
  return { content: content as BetaContentBlock[], stop_reason, usage: { input_tokens: 2400, output_tokens: 300 } } as unknown as BetaMessage;
}
const answers = (value: unknown) => reply([{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: JSON.stringify(value) }], "end_turn");

function scripted(...responses: Array<BetaMessage | Error>) {
  const seen: MessageCreateParamsNonStreaming[] = [];
  return {
    seen,
    callModel: async (params: MessageCreateParamsNonStreaming) => {
      seen.push(structuredClone(params));
      const next = responses.shift();
      if (!next) throw new Error("The script ran out.");
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

type AuditRow = { actorId: string | null; entity: string; purpose: string; route: string | null; meta: Record<string, unknown> };

async function questionRows(tenantId: string): Promise<AuditRow[]> {
  return asOperator(tenantId, async (q) =>
    (
      await q(
        `SELECT "actorId", entity, purpose, route, meta FROM "AuditLog" WHERE "tenantId" = $1 AND entity = $2 ORDER BY at`,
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

describe("reading a notice of death from a photo", () => {
  it("offers the deceased's details, checked, and sends the provider the photo and nothing about the parlour", async () => {
    const model = scripted(answers(NOTICE));
    const result = await readNoticeAsOffice(ownerA, PHOTO, { callModel: model.callModel, env: switchedOn, now: NOW });
    assert.deepEqual(result, {
      ok: true,
      reading: {
        fullName: "Thabo Nkosi",
        idNumber: "8001015009087",
        dateOfDeath: "2026-10-27",
        placeOfDeath: "Philadelphia Hospital, Dennilton",
        setAside: [],
      },
    });
    assert.equal(model.seen.length, 1);
    const content = model.seen[0].messages[0].content as Array<{ type: string; source?: { media_type: string; data: string } }>;
    assert.equal(content[0].source?.media_type, "image/jpeg");
    assert.equal(content[0].source?.data, Buffer.from(PHOTO).toString("base64"));
    assert.doesNotMatch(JSON.stringify(model.seen[0]), new RegExp(`${TENANT_A.id}|${USER_A.email}`));
  });

  it("writes one row naming who sent the photo, with what it cost and nothing it read", async () => {
    await readNoticeAsOffice(ownerA, PHOTO, { callModel: scripted(answers(NOTICE)).callModel, env: switchedOn, now: NOW });
    const rows = await questionRows(TENANT_A.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actorId, USER_A.id);
    assert.equal(rows[0].route, "/cases/new");
    assert.match(rows[0].purpose, /notice of death to the model provider/);
    assert.equal(rows[0].meta.tools, NOTICE_TOOL);
    assert.equal(rows[0].meta.outcome, "ANSWERED");
    assert.equal(rows[0].meta.inputTokens, 2400);
    assert.doesNotMatch(JSON.stringify(rows[0]), /THABO|Thabo|NKOSI|8001015009087|Philadelphia/);
    assert.deepEqual(await questionRows(TENANT_B.id), []);
  });

  it("is refused to a driver, and with no key, before the model is asked", async () => {
    const model = scripted();
    assert.deepEqual(await readNoticeAsOffice(driverA, PHOTO, { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: NOTICE_ROLE_REFUSED,
    });
    assert.deepEqual(await readNoticeAsOffice(ownerA, PHOTO, { callModel: model.callModel, env: {} }), {
      ok: false,
      error: NOT_CONNECTED,
    });
    assert.equal(model.seen.length, 0);
    assert.deepEqual(await questionRows(TENANT_A.id), []);
  });

  it("sends nothing that is not a photo, or is larger than the page sends", async () => {
    const model = scripted();
    const pdf = new TextEncoder().encode("%PDF-1.7 a notice");
    assert.deepEqual(await readNoticeAsOffice(ownerA, pdf, { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: NOTICE_PHOTO_UNREADABLE_TYPE,
    });
    const huge = new Uint8Array(NOTICE_PHOTO_MAX_BYTES + 1);
    huge.set(PHOTO);
    assert.deepEqual(await readNoticeAsOffice(ownerA, huge, { callModel: model.callModel, env: switchedOn }), {
      ok: false,
      error: NOTICE_PHOTO_TOO_LARGE,
    });
    assert.equal(model.seen.length, 0);
  });

  it("counts against the office's questions for the day, and stops at the limit", async () => {
    const env = { ...switchedOn, ASSISTANT_OFFICE_DAILY_LIMIT: "2" };
    const model = scripted(reply([{ type: "text", text: "Nobody." }], "end_turn"), answers(NOTICE), answers(NOTICE));
    assert.equal((await askAsOffice(ownerA, [], "Who is in the cold room?", { callModel: model.callModel, env, now: NOW })).ok, true);
    assert.equal((await readNoticeAsOffice(ownerA, PHOTO, { callModel: model.callModel, env, now: NOW })).ok, true);
    assert.deepEqual(await readNoticeAsOffice(ownerA, PHOTO, { callModel: model.callModel, env, now: NOW }), {
      ok: false,
      error: NOTICE_LIMIT,
    });
    assert.equal(model.seen.length, 2);
  });

  it("says what to do when the photo is not a notice, or nothing on it is certain", async () => {
    const model = scripted(
      answers({ ...NOTICE, document: "something_else", forenames: null, surname: null, id_number: null, date_of_death: null, place_of_death: null }),
      answers({ ...NOTICE, forenames: null, surname: null, id_number: null, date_of_death: null, place_of_death: null }),
    );
    const deps = { callModel: model.callModel, env: switchedOn, now: NOW };
    assert.deepEqual(await readNoticeAsOffice(ownerA, PHOTO, deps), { ok: false, error: NOTICE_NOT_A_NOTICE });
    assert.deepEqual(await readNoticeAsOffice(ownerA, PHOTO, deps), { ok: false, error: NOTICE_NOTHING_CERTAIN });
  });

  it("sets aside an ID number read wrong rather than offering it", async () => {
    const model = scripted(answers({ ...NOTICE, id_number: "8001015009086" }));
    const result = await readNoticeAsOffice(ownerA, PHOTO, { callModel: model.callModel, env: switchedOn, now: NOW });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.reading.idNumber, null);
      assert.deepEqual(result.reading.setAside, ["idNumber"]);
    }
  });

  it("fails as a sentence when the provider is down, declines, or runs out of room, and records each", async () => {
    const model = scripted(
      new Error("503 overloaded"),
      reply([], "refusal"),
      reply([{ type: "text", text: '{"document":"notice_of_death","forenames":"TH' }], "max_tokens"),
    );
    const deps = { callModel: model.callModel, env: switchedOn, now: NOW };
    const original = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(await readNoticeAsOffice(ownerA, PHOTO, deps), { ok: false, error: NOTICE_COULD_NOT_READ });
    } finally {
      console.error = original;
    }
    assert.deepEqual(await readNoticeAsOffice(ownerA, PHOTO, deps), { ok: false, error: NOTICE_DECLINED });
    assert.deepEqual(await readNoticeAsOffice(ownerA, PHOTO, deps), { ok: false, error: NOTICE_COULD_NOT_READ });
    assert.deepEqual(
      (await questionRows(TENANT_A.id)).map((row) => row.meta.outcome),
      ["FAILED", "DECLINED", "UNFINISHED"],
    );
  });
});
