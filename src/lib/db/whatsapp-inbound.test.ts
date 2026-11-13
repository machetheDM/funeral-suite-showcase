/**
 * Messages to a parlour's WhatsApp number (migration 20261029120000),
 * against the real database: stored once whatever Meta resends, joined
 * into one draft per first call, only ever in the parlour the line names,
 * never in a trial, recorded without their words, and never rewritten.
 *
 *   npx tsx --test src/lib/db/whatsapp-inbound.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { disconnect } from "./client";
import {
  TENANT_A,
  TENANT_B,
  TENANT_T,
  appPool,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  seedTrialFixture,
  seedTwoTenants,
  setTenantKind,
} from "./test-support";
import { DRAFT_JOINS_HOURS, storeInbound } from "@/lib/whatsapp/inbound";
import { FIXTURE_LINE_ID, textMessage, webhook } from "@/lib/whatsapp/webhook-fixture";
import { inboundMessages, type InboundMessage } from "@/lib/whatsapp/webhook";
import type { WhatsAppLine } from "@/lib/whatsapp/config";

const LINE_A: WhatsAppLine = { phoneNumberId: FIXTURE_LINE_ID, parlour: TENANT_A.slug, tenantId: TENANT_A.id, number: "+27 82 000 0001" };

let app: Pool;

before(async () => {
  app = appPool();
});

beforeEach(async () => {
  await seedTwoTenants();
});

after(async () => {
  await clearFixtures();
  await app.end();
  await closeAdminPool();
  await disconnect();
});

const NIGHT = new Date("2026-10-29T23:05:00.000Z");
const minutes = (count: number) => new Date(NIGHT.getTime() + count * 60_000);

function text(id: string, body: string, at = NIGHT, from = "27820000043"): InboundMessage {
  return inboundMessages(webhook([textMessage(id, body, at, from)]))[0];
}

async function drafts(tenantId: string = TENANT_A.id) {
  const { rows } = await asOperator(tenantId, (q) =>
    q(`SELECT "id", "source", "rawText", "status", "createdByUserId" FROM "IntakeDraft" ORDER BY "createdAt"`),
  );
  return rows;
}

async function messages(tenantId: string = TENANT_A.id) {
  const { rows } = await asOperator(tenantId, (q) =>
    q(`SELECT "id", "intakeDraftId", "providerMessageId", "direction", "kind" FROM "WhatsAppMessage" ORDER BY "sentAt"`),
  );
  return rows;
}

describe("a message to the parlour's WhatsApp", () => {
  it("becomes a draft in Intake, worded as a pasted chat, saved by nobody of the parlour's", async () => {
    assert.equal(await storeInbound(LINE_A, text("wamid.1", "Gogo passed at home tonight. Ga-Masemola."), NIGHT), "stored");
    const [draft] = await drafts();
    assert.equal(draft.source, "WHATSAPP");
    assert.equal(draft.status, "OPEN");
    assert.equal(draft.createdByUserId, null);
    assert.equal(draft.rawText, "[30/10/2026, 01:05] Thabo (+27 82 000 0043): Gogo passed at home tonight. Ga-Masemola.");
  });

  it("is stored once however many times Meta sends it, even twice at the same moment", async () => {
    const message = text("wamid.twice", "Please come.");
    const outcomes = await Promise.all([storeInbound(LINE_A, message, NIGHT), storeInbound(LINE_A, message, NIGHT)]);
    assert.deepEqual(outcomes.sort(), ["already", "stored"]);
    assert.equal(await storeInbound(LINE_A, message, NIGHT), "already");
    assert.equal((await messages()).length, 1);
    assert.equal((await drafts()).length, 1);
  });

  it("joins the open draft from the same number, so three short messages are one first call", async () => {
    await storeInbound(LINE_A, text("wamid.a", "Hello", minutes(0)), minutes(0));
    await Promise.all([
      storeInbound(LINE_A, text("wamid.b", "My mother passed", minutes(1)), minutes(1)),
      storeInbound(LINE_A, text("wamid.c", "She is at Philadelphia Hospital", minutes(2)), minutes(2)),
    ]);
    const all = await drafts();
    assert.equal(all.length, 1);
    const lines = String(all[0].rawText).split("\n");
    assert.equal(lines.length, 3);
    assert.match(lines[0], /: Hello$/);
    assert.equal(new Set((await messages()).map((row) => row.intakeDraftId)).size, 1);
  });

  it("opens a new draft for another number, after the hours a first call is joined for, or once the draft was dealt with", async () => {
    await storeInbound(LINE_A, text("wamid.1", "Hello", minutes(0)), minutes(0));
    await storeInbound(LINE_A, text("wamid.2", "Another family", minutes(1), "27820000099"), minutes(1));
    assert.equal((await drafts()).length, 2);

    const later = minutes(DRAFT_JOINS_HOURS * 60 + 1);
    await storeInbound(LINE_A, text("wamid.3", "Again, a day later", later), later);
    assert.equal((await drafts()).length, 3);

    await asOperator(TENANT_A.id, (q) => q(`UPDATE "IntakeDraft" SET "status" = 'DISCARDED', "discardedAt" = now() WHERE "rawText" LIKE '%a day later%'`));
    await storeInbound(LINE_A, text("wamid.4", "Still there?", minutes(DRAFT_JOINS_HOURS * 60 + 2)), minutes(DRAFT_JOINS_HOURS * 60 + 2));
    assert.equal((await drafts()).length, 4);
  });

  it("is recorded in the trail without its words or the number", async () => {
    await storeInbound(LINE_A, text("wamid.1", "Gogo passed at home tonight."), NIGHT);
    const { rows } = await asOperator(TENANT_A.id, (q) =>
      q(`SELECT "actorId", "action", "route", "meta" FROM "AuditLog" WHERE "entity" = 'WhatsAppMessage'`),
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actorId, null);
    assert.equal(rows[0].route, "/whatsapp/webhook");
    assert.equal((rows[0].meta as { kind: string }).kind, "TEXT");
    assert.doesNotMatch(JSON.stringify(rows[0].meta), /Gogo|2782/);
  });
});

describe("the parlour a message is stored in", () => {
  it("is the one the line names, and no other parlour sees it", async () => {
    await storeInbound(LINE_A, text("wamid.1", "For parlour A"), NIGHT);
    assert.equal((await drafts(TENANT_B.id)).length, 0);
    const seen = await asTenant(app, TENANT_B.id, (q) => q(`SELECT 1 FROM "WhatsAppMessage"`));
    assert.equal(seen.rows.length, 0);
  });

  it("stores nothing when the line's parlour and its id do not agree, so two ids swapped by mistake cross nothing", async () => {
    const swapped = { ...LINE_A, tenantId: TENANT_B.id };
    assert.equal(await storeInbound(swapped, text("wamid.1", "For parlour A"), NIGHT), "not-this-parlour");
    assert.equal((await drafts(TENANT_B.id)).length, 0);
    assert.equal(await storeInbound({ ...LINE_A, phoneNumberId: "999999999" }, text("wamid.2", "x"), NIGHT), "not-this-parlour");
  });

  it("is never a trial parlour, which holds made-up people only", async () => {
    await seedTrialFixture();
    const trialLine = { ...LINE_A, parlour: TENANT_T.slug, tenantId: TENANT_T.id };
    assert.equal(await storeInbound(trialLine, text("wamid.1", "A real family"), NIGHT), "not-this-parlour");
    assert.equal((await drafts(TENANT_T.id)).length, 0);
  });

  it("is never the demonstration parlour, which strangers are shown", async () => {
    await setTenantKind(TENANT_A.id, "DEMO");
    try {
      assert.equal(await storeInbound(LINE_A, text("wamid.1", "A real family"), NIGHT), "not-this-parlour");
      assert.equal((await drafts()).length, 0);
    } finally {
      await setTenantKind(TENANT_A.id, "LIVE");
    }
  });
});

describe("a stored message", () => {
  it("is not rewritten or deleted by the application, and a reply must name who sent it", async () => {
    await storeInbound(LINE_A, text("wamid.1", "Gogo passed"), NIGHT);
    await assert.rejects(asTenant(app, TENANT_A.id, (q) => q(`UPDATE "WhatsAppMessage" SET "body" = 'changed'`)), /permission denied/);
    await assert.rejects(asTenant(app, TENANT_A.id, (q) => q(`DELETE FROM "WhatsAppMessage"`)), /permission denied/);
    const [draft] = await drafts();
    await assert.rejects(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "WhatsAppMessage" ("id", "tenantId", "intakeDraftId", "direction", "providerMessageId", "lineId", "contactNumber", "kind", "body", "sentAt")
           VALUES (gen_random_uuid(), $1, $2, 'OUT', 'wamid.out', $3, '27820000043', 'TEXT', 'We are on our way.', now())`,
          [TENANT_A.id, draft.id, FIXTURE_LINE_ID],
        ),
      ),
      /WhatsAppMessage_who/,
    );
  });
});
