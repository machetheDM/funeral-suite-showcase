/**
 * Replying to a family from the parlour's WhatsApp, and playing what they
 * sent, against the real database: only to the number that wrote, only
 * within WhatsApp's 24 hours, recorded before anything leaves, kept with
 * the name of who sent it, and never across parlours.
 *
 *   npx tsx --test src/lib/db/whatsapp-reply.test.ts
 */
import { describe, it, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import {
  DRIVER_A,
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";
import { storeInbound } from "@/lib/whatsapp/inbound";
import { REPLY_WINDOW_CLOSED, REPLY_WINDOW_HOURS } from "@/lib/whatsapp/reply";
import { FIXTURE_LINE_ID, textMessage, webhook } from "@/lib/whatsapp/webhook-fixture";
import { inboundMessages } from "@/lib/whatsapp/webhook";
import type { WhatsAppLine } from "@/lib/whatsapp/config";

const LINE_A: WhatsAppLine = { phoneNumberId: FIXTURE_LINE_ID, parlour: TENANT_A.slug, tenantId: TENANT_A.id, number: "+27 82 000 0001" };
const owner: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const driver: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const context = { purpose: "test: a reply on WhatsApp", route: "/intake" };

beforeEach(async () => {
  await seedTwoTenants();
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

const hoursAgo = (count: number) => new Date(Date.now() - count * 3_600_000);

/** A message from the family, arrived when it was sent, and the draft it is in. */
async function arrived(id: string, body: string, at: Date, extra: Record<string, unknown> = {}): Promise<string> {
  const [message] = inboundMessages(webhook([{ ...textMessage(id, body, at), ...extra }]));
  assert.equal(await storeInbound(LINE_A, message, at), "stored");
  const { rows } = await asOperator(TENANT_A.id, (q) =>
    q(`SELECT "intakeDraftId", "id" FROM "WhatsAppMessage" WHERE "providerMessageId" = $1`, [id]),
  );
  return rows[0].intakeDraftId as string;
}

async function trail(action: string) {
  const { rows } = await asOperator(TENANT_A.id, (q) =>
    q(`SELECT "actorId", "meta" FROM "AuditLog" WHERE "entity" = 'WhatsAppMessage' AND "action" = $1`, [action]),
  );
  return rows;
}

describe("a reply on the parlour's WhatsApp", () => {
  it("goes to the number that wrote, from the line it wrote to, and is recorded before it leaves", async () => {
    const draftId = await arrived("wamid.1", "Gogo passed at home tonight.", hoursAgo(1));
    const to = await withActor(owner, context, (dal) => dal.whatsApp.replyTo(draftId));
    assert.deepEqual(to, { lineId: FIXTURE_LINE_ID, to: "27820000043" });
    const [exported] = await trail("EXPORT");
    assert.equal(exported.actorId, USER_A.id);
    assert.deepEqual(exported.meta, { reply: true, intakeDraftId: draftId });
  });

  it("is kept with Meta's id and the name of who sent it, and does not change what the family said", async () => {
    const draftId = await arrived("wamid.1", "Gogo passed at home tonight.", hoursAgo(1));
    await withActor(owner, context, (dal) =>
      dal.whatsApp.recordReply({ draftId, lineId: FIXTURE_LINE_ID, to: "27820000043", body: "We are on our way.", providerMessageId: "wamid.OUT1" }),
    );
    const [draft] = await withActor(owner, context, (dal) => dal.intakeDrafts.listOpen());
    assert.deepEqual(
      draft.whatsAppMessages.map((message) => [message.direction, message.body, message.sentBy?.name ?? null]),
      [
        ["IN", "Gogo passed at home tonight.", null],
        ["OUT", "We are on our way.", USER_A.name],
      ],
    );
    assert.doesNotMatch(draft.rawText, /on our way/);
    assert.equal((await trail("CREATE")).filter((row) => row.actorId === USER_A.id).length, 1);
  });

  it("is refused once 24 hours have passed since their last message, counted from any draft", async () => {
    const old = await arrived("wamid.1", "Are you there?", hoursAgo(REPLY_WINDOW_HOURS + 1));
    await assert.rejects(withActor(owner, context, (dal) => dal.whatsApp.replyTo(old)), { message: REPLY_WINDOW_CLOSED });
    assert.equal((await trail("EXPORT")).length, 0, "nothing recorded as leaving when nothing may");

    // They wrote again since, into a new draft: WhatsApp's 24 hours are about them, not the draft.
    await arrived("wamid.2", "Hello again", hoursAgo(2));
    const to = await withActor(owner, context, (dal) => dal.whatsApp.replyTo(old));
    assert.equal(to.to, "27820000043");
  });

  it("is refused for a draft that was set aside, or one that did not come from WhatsApp", async () => {
    const draftId = await arrived("wamid.1", "Gogo passed", hoursAgo(1));
    await withActor(owner, context, (dal) => dal.intakeDrafts.discard(draftId));
    await assert.rejects(withActor(owner, context, (dal) => dal.whatsApp.replyTo(draftId)), /no longer open/);

    const pasted = await withActor(owner, context, (dal) => dal.intakeDrafts.create({ source: "WHATSAPP", rawText: "Pasted from a phone" }));
    await assert.rejects(withActor(owner, context, (dal) => dal.whatsApp.replyTo(pasted.id)), /nobody to reply to/);
  });

  it("is the office's to send, not a driver's, and never another parlour's", async () => {
    const draftId = await arrived("wamid.1", "Gogo passed", hoursAgo(1));
    await assert.rejects(withActor(driver, context, (dal) => dal.whatsApp.replyTo(draftId)), AccessDeniedError);
    await assert.rejects(withActor(ownerB, context, (dal) => dal.whatsApp.replyTo(draftId)), /no longer open/);
    await assert.rejects(
      withActor(ownerB, context, (dal) =>
        dal.whatsApp.recordReply({ draftId, lineId: FIXTURE_LINE_ID, to: "27820000043", body: "x", providerMessageId: "wamid.B" }),
      ),
    );
  });
});

describe("a voice note on the parlour's WhatsApp", () => {
  const voice = { type: "audio", audio: { id: "1049", mime_type: "audio/ogg; codecs=opus", voice: true }, text: undefined };

  it("is fetched by Meta's id when a person presses Play, and that is recorded as a read", async () => {
    await arrived("wamid.V", "", hoursAgo(1), voice);
    const { rows } = await asOperator(TENANT_A.id, (q) => q(`SELECT "id" FROM "WhatsAppMessage" WHERE "providerMessageId" = 'wamid.V'`));
    const media = await withActor(owner, context, (dal) => dal.whatsApp.mediaFor(rows[0].id as string));
    assert.deepEqual(media, { mediaId: "1049", mediaType: "audio/ogg; codecs=opus", kind: "VOICE" });
    const reads = await trail("READ");
    assert.equal(reads.length, 1);
    assert.deepEqual(reads[0].meta, { media: "VOICE" });
  });

  it("is nothing to play for words, and nothing another parlour or a driver can play", async () => {
    await arrived("wamid.T", "Words only", hoursAgo(1));
    await arrived("wamid.V", "", hoursAgo(1), voice);
    const { rows } = await asOperator(TENANT_A.id, (q) => q(`SELECT "id", "providerMessageId" FROM "WhatsAppMessage" ORDER BY "providerMessageId"`));
    const [words, note] = [rows.find((row) => row.providerMessageId === "wamid.T")!, rows.find((row) => row.providerMessageId === "wamid.V")!];
    await assert.rejects(withActor(owner, context, (dal) => dal.whatsApp.mediaFor(words.id as string)), /nothing to play/);
    await assert.rejects(withActor(ownerB, context, (dal) => dal.whatsApp.mediaFor(note.id as string)), /nothing to play/);
    await assert.rejects(withActor(driver, context, (dal) => dal.whatsApp.mediaFor(note.id as string)), AccessDeniedError);
  });
});
