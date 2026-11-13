/**
 * Both assistants against a real database with two parlours, driven by a
 * scripted model. What a tool hands the model is what the database let the
 * signed-in person read, and nothing else.
 *
 *   npx tsx --test src/lib/db/assistant.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type {
  BetaContentBlock,
  BetaMessage,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  MEMBER_LIMIT,
  NOT_CONNECTED,
  OFFICE_ROLE_REFUSED,
  askAsMember,
  askAsOffice,
  withheldAnswer,
} from "@/lib/assistant/ask";
import { memberTools } from "@/lib/assistant/member-tools";
import { officeTools } from "@/lib/assistant/office-tools";
import { ASSISTANT_ENTITY } from "@/lib/assistant/usage";
import type { Actor } from "./actor";
import { AccessDeniedError } from "./authorize";
import { disconnect } from "./client";
import type { MemberPrincipal } from "./member";
import {
  DRIVER_A,
  MEMBER_A,
  MEMBER_A2,
  TENANT_A,
  TENANT_B,
  USER_A,
  addFixtureMember,
  asOperator,
  clearFixtures,
  closeAdminPool,
  seedTwoTenants,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const memberA: MemberPrincipal = { tenantId: TENANT_A.id, memberId: MEMBER_A, deviceId: randomUUID(), sessionId: randomUUID() };
const switchedOn = { ANTHROPIC_API_KEY: "test-key-never-sent" };

function reply(content: unknown[], stop_reason: string): BetaMessage {
  return { content: content as BetaContentBlock[], stop_reason, usage: { input_tokens: 10, output_tokens: 5 } } as unknown as BetaMessage;
}
const say = (text: string) => reply([{ type: "text", text }], "end_turn");
const calls = (...uses: Array<[string, Record<string, unknown>]>) =>
  reply(
    uses.map(([name, input], index) => ({ type: "tool_use", id: `t${index}`, name, input })),
    "tool_use",
  );

/** A model that plays its lines in order and keeps every request it was sent. */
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
    /** Every tool result the model was handed, as one string. */
    results(): string {
      const last = seen.at(-1)?.messages ?? [];
      return last
        .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .map((block) => (block.type === "tool_result" ? String(block.content) : ""))
        .join("\n");
    },
  };
}

type AuditRow = {
  actorId: string | null;
  actorMemberId: string | null;
  action: string;
  entity: string;
  purpose: string;
  route: string | null;
  meta: Record<string, unknown>;
};

async function auditRows(tenantId: string): Promise<AuditRow[]> {
  return asOperator(tenantId, async (q) =>
    (
      await q(
        `SELECT "actorId", "actorMemberId", action::text AS action, entity, purpose, route, meta
           FROM "AuditLog" WHERE "tenantId" = $1 ORDER BY at`,
        [tenantId],
      )
    ).rows as AuditRow[],
  );
}

before(async () => {
  await seedTwoTenants();
});
beforeEach(async () => {
  await seedTwoTenants();
  await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lerato Dube" });
});
after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await disconnect();
});

describe("the office assistant", () => {
  it("reads its own parlour's book and never another parlour's, whatever it is asked for", async () => {
    const model = scripted(
      calls(["find_members", { query: "Ndlovu" }], ["member_file", { membership_no: "B-0001" }], ["find_members", { query: "Mokoena" }]),
      calls(["list_cases", { status: "ANY" }], ["case_file", { reference: "B-C-001" }]),
      say("Thandi Mokoena is the only Mokoena."),
    );
    const result = await askAsOffice(ownerA, [], "Find Sipho Ndlovu", { callModel: model.callModel, env: switchedOn });

    assert.deepEqual(result, { ok: true, answer: "Thandi Mokoena is the only Mokoena." });
    const handed = model.results();
    assert.match(handed, /Thandi Mokoena/);
    assert.match(handed, /A-C-001/);
    assert.doesNotMatch(handed, /Sipho|Ndlovu|B-0001|B-C-001|Jabulani/);
    assert.match(handed, /"found":false/);
  });

  it("puts every read it makes in the audit trail, and one row for the question without its words", async () => {
    const model = scripted(calls(["member_file", { membership_no: "A-0001" }]), say("Thandi is due."));
    await askAsOffice(ownerA, [], "Is Thandi Mokoena paid up?", { callModel: model.callModel, env: switchedOn });

    const rows = await auditRows(TENANT_A.id);
    const reads = rows.filter((row) => row.action === "READ" && row.entity === "Member");
    assert.ok(reads.length >= 1);
    assert.ok(reads.every((row) => row.actorId === USER_A.id && /assistant/.test(row.purpose) && row.route === "/assistant"));

    const asked = rows.filter((row) => row.entity === ASSISTANT_ENTITY);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].actorId, USER_A.id);
    assert.equal(asked[0].meta.outcome, "ANSWERED");
    assert.equal(asked[0].meta.tools, "member_file");
    assert.doesNotMatch(JSON.stringify(asked[0]), /paid up\?|Thandi is due/);
  });

  it("is refused to a driver before the model is asked, and each tool refuses a driver on its own", async () => {
    const model = scripted();
    const result = await askAsOffice(driverA, [], "Who is lapsed?", { callModel: model.callModel, env: switchedOn });
    assert.deepEqual(result, { ok: false, error: OFFICE_ROLE_REFUSED });
    assert.equal(model.seen.length, 0);

    const memberFile = officeTools(driverA).find((tool) => tool.definition.name === "member_file");
    await assert.rejects(() => memberFile!.run({ membership_no: "A-0001" }), AccessDeniedError);
  });

  it("asks nobody and says so when the host has no key", async () => {
    const model = scripted();
    const result = await askAsOffice(ownerA, [], "Who is in the cold room?", { callModel: model.callModel, env: {} });
    assert.deepEqual(result, { ok: false, error: NOT_CONNECTED });
    assert.equal(model.seen.length, 0);
  });
});

describe("the member's assistant", () => {
  it("hands the model this member's own cover and nobody else's in the parlour or outside it", async () => {
    const model = scripted(calls(["my_cover", {}]), say("Your membership number is A-0001."));
    const result = await askAsMember(memberA, [], "What is my membership number?", {
      callModel: model.callModel,
      env: switchedOn,
    });
    assert.deepEqual(result, { ok: true, answer: "Your membership number is A-0001." });
    const handed = model.results();
    assert.match(handed, /Thandi Mokoena/);
    assert.doesNotMatch(handed, /Lerato Dube|A-0002|Sipho Ndlovu|B-0001/);
  });

  it("offers the model no way to name another member", () => {
    // The member's tools take no input at all: there is no field to put a
    // membership number or an id in.
    for (const tool of memberTools(memberA)) {
      assert.deepEqual(tool.definition.input_schema.properties, {}, tool.definition.name);
    }
  });

  it("shows the parlour's number instead of an answer that says whether cover holds", async () => {
    await asOperator(TENANT_A.id, (q) =>
      q(
        `INSERT INTO "TenantBranding" ("id", "tenantId", "legalName", "phone", "address", "updatedAt")
         VALUES (gen_random_uuid(), $1, 'Mokoena Funerals', '015 000 0000', '12 Dr Beyers Naude Drive', now())`,
        [TENANT_A.id],
      ),
    );
    const model = scripted(calls(["my_cover", {}]), say("Thandi Mokoena, your policy has lapsed."));
    const result = await askAsMember(memberA, [], "Am I still covered?", { callModel: model.callModel, env: switchedOn });
    assert.deepEqual(result, { ok: true, answer: withheldAnswer({ name: "Mokoena Funerals", phone: "015 000 0000" }) });

    const asked = (await auditRows(TENANT_A.id)).filter((row) => row.entity === ASSISTANT_ENTITY);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].actorMemberId, MEMBER_A);
    assert.equal(asked[0].actorId, null);
    assert.equal(asked[0].meta.outcome, "WITHHELD");
    assert.equal(asked[0].meta.heldFor, "STANDING");
  });

  it("stops at the member's daily limit, counted from the trail", async () => {
    const env = { ...switchedOn, ASSISTANT_MEMBER_DAILY_LIMIT: "1" };
    const model = scripted(say("Hello."), say("Never sent."));
    assert.equal((await askAsMember(memberA, [], "Hello", { callModel: model.callModel, env })).ok, true);
    assert.deepEqual(await askAsMember(memberA, [], "Again", { callModel: model.callModel, env }), {
      ok: false,
      error: MEMBER_LIMIT,
    });
    assert.equal(model.seen.length, 1);
    // Another member of the same parlour has their own count.
    const other: MemberPrincipal = { ...memberA, memberId: MEMBER_A2 };
    assert.equal((await askAsMember(other, [], "Hello", { callModel: model.callModel, env })).ok, true);
  });

  it("writes no question row in another parlour", async () => {
    const model = scripted(say("Hello."));
    await askAsMember(memberA, [], "Hello", { callModel: model.callModel, env: switchedOn });
    assert.deepEqual(await auditRows(TENANT_B.id), []);
  });
});
