/**
 * Member messages, through the data layer and the database's own guards.
 *
 * No sender is connected, so nothing here sends. What these prove is who a
 * message could ever be addressed to: in a demonstration, a worker who agreed
 * and nobody else; in a DEMO parlour, never a member.
 *
 *   npx tsx --test src/lib/db/member-messages.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AccessDeniedError, withActor } from "./dal";
import type { Actor } from "./actor";
import { disconnect } from "./client";
import { SUGGESTED_WORDING } from "@/lib/member-messages";
import { parlourDayOf } from "@/lib/parlour-time";
import {
  TENANT_A,
  TENANT_B,
  USER_A,
  USER_B,
  DRIVER_A,
  adminPool,
  seedTwoTenants,
  clearFixtures,
  closeAdminPool,
  setTenantKind,
} from "./test-support";

const ownerA: Actor = { userId: USER_A.id, tenantId: TENANT_A.id, email: USER_A.email, role: "OWNER" };
const ownerB: Actor = { userId: USER_B.id, tenantId: TENANT_B.id, email: USER_B.email, role: "OWNER" };
const driverA: Actor = { userId: DRIVER_A.id, tenantId: TENANT_A.id, email: DRIVER_A.email, role: "DRIVER" };
const staffA: Actor = { ...ownerA, role: "STAFF" };

const purpose = { purpose: "set up member messages", route: "/messages" };
const PERIOD = parlourDayOf(new Date()).slice(0, 7);

const demonstration = { mode: "DEMONSTRATION" as const, reminderDay: 5, howToPay: "Pay at the office.", holdDaysAfterClaim: 30 };

/** A statement as the operator, inside one parlour, as test-support does it. */
async function asOperatorIn(tenantId: string, sql: string, params: unknown[] = []): Promise<void> {
  const client = await adminPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await client.query(sql, params);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function enrol(no: string, fullName: string, phone: string | null = null) {
  const member = await withActor(ownerA, purpose, (dal) =>
    dal.members.create({ membershipNo: no, fullName, monthlyPremiumCents: 15_000 }),
  );
  if (phone) {
    await withActor(ownerA, purpose, (dal) =>
      dal.members.setMessageContact(member.id, { phone, smsConsent: false, whatsappConsent: true }),
    );
  }
  return member;
}

async function standIn(name: string, phone: string, userId?: string) {
  return withActor(ownerA, purpose, (dal) =>
    dal.messages.addStandIn({ name, phone, channel: "WHATSAPP", agreed: true, userId }),
  );
}

async function readyToDemonstrate() {
  await withActor(ownerA, purpose, (dal) => dal.messages.saveSettings(demonstration));
  await withActor(ownerA, purpose, (dal) => dal.messages.saveTemplate("MISSED_PREMIUM", SUGGESTED_WORDING.MISSED_PREMIUM));
  await withActor(ownerA, purpose, (dal) => dal.messages.saveTemplate("PREMIUM_RECEIVED", SUGGESTED_WORDING.PREMIUM_RECEIVED));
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

describe("how messages are switched on", () => {
  it("has them off, with no wording and no stand-ins, until somebody sets them up", async () => {
    const setup = await withActor(ownerA, purpose, (dal) => dal.messages.setup());
    assert.equal(setup.mode, "OFF");
    assert.deepEqual(setup.templates, {});
    assert.deepEqual(setup.standIns, []);
  });

  it("refuses to go live, because sending to members is not built", async () => {
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.messages.saveSettings({ ...demonstration, mode: "LIVE" })),
      /cannot go live yet/,
    );
    const setup = await withActor(ownerA, purpose, (dal) => dal.messages.setup());
    assert.equal(setup.mode, "OFF");
  });

  it("lets only the owner change the mode, and refuses a driver the screen altogether", async () => {
    await assert.rejects(
      () => withActor(staffA, purpose, (dal) => dal.messages.saveSettings(demonstration)),
      AccessDeniedError,
    );
    await assert.rejects(() => withActor(driverA, purpose, (dal) => dal.messages.setup()), AccessDeniedError);
  });

  it("refuses a reminder day that does not exist in every month", async () => {
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.messages.saveSettings({ ...demonstration, reminderDay: 31 })),
      /1 to 28/,
    );
  });

  it("cannot put a DEMO parlour live even from the database, whatever the application says", async () => {
    await setTenantKind(TENANT_A.id, "DEMO");
    try {
      await assert.rejects(
        () =>
          asOperatorIn(
            TENANT_A.id,
            `INSERT INTO "MessageSettings" ("id", "tenantId", "mode") VALUES (gen_random_uuid(), $1, 'LIVE')`,
            [TENANT_A.id],
          ),
        /DEMO parlour cannot send live messages/,
      );
    } finally {
      await setTenantKind(TENANT_A.id, "LIVE");
    }
  });
});

describe("the wording is the parlour's, and saving it is approving it", () => {
  it("stores who approved the wording and when", async () => {
    const row = await withActor(ownerA, purpose, (dal) =>
      dal.messages.saveTemplate("MISSED_PREMIUM", SUGGESTED_WORDING.MISSED_PREMIUM),
    );
    assert.equal(row.approvedByUserId, USER_A.id);
    assert.ok(row.approvedAt instanceof Date);
  });

  it("refuses wording with a blank it cannot fill in, or with no member's name", async () => {
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.messages.saveTemplate("MISSED_PREMIUM", "{parlour}: {name}, you owe {balance}.")),
      /\{balance\} is not something/,
    );
    await assert.rejects(
      () => withActor(ownerA, purpose, (dal) => dal.messages.saveTemplate("MISSED_PREMIUM", "{parlour}: your premium is late.")),
      /Include \{name\}/,
    );
  });
});

describe("stand-ins are workers who agreed, and never more than five", () => {
  it("records a worker on the number they gave, in one form however it was typed", async () => {
    const row = await standIn("Lerato Mashego", "082 123 4567", USER_A.id);
    assert.equal(row.phone, "+27821234567");
    assert.equal(row.name, "Lerato Mashego");
    assert.equal(row.recordedByUserId, USER_A.id);
  });

  it("refuses a worker whose agreement was not recorded", async () => {
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.messages.addStandIn({ name: "Thabo Molefe", phone: "0821234567", channel: "SMS", agreed: false }),
        ),
      /Record that they agreed/,
    );
  });

  it("refuses a landline and a number that is already a stand-in", async () => {
    await assert.rejects(() => standIn("Thabo Molefe", "015 000 0001"), /not a South African mobile number/);
    await standIn("Thabo Molefe", "0821234567");
    await assert.rejects(() => standIn("Thabo Again", "+27 82 123 4567"), /already a stand-in/);
  });

  it("takes five and refuses the sixth", async () => {
    for (const n of [1, 2, 3, 4, 5]) await standIn(`Worker ${n}`, `082123000${n}`);
    await assert.rejects(() => standIn("Worker 6", "0821230006"), /at most 5 stand-ins/);
    const setup = await withActor(ownerA, purpose, (dal) => dal.messages.setup());
    assert.equal(setup.standIns.length, 5);
  });

  it("refuses the sixth in the database too, when the application is not asked", async () => {
    for (const n of [1, 2, 3, 4, 5]) await standIn(`Worker ${n}`, `082123000${n}`);
    await assert.rejects(
      () =>
        asOperatorIn(
          TENANT_A.id,
          `INSERT INTO "MessageStandIn" ("id", "tenantId", "name", "phone", "channel")
           VALUES (gen_random_uuid(), $1, 'Worker 6', '+27821230006', 'SMS')`,
          [TENANT_A.id],
        ),
      /at most five demonstration stand-ins/,
    );
  });

  it("makes room when a stand-in is removed, and keeps the row", async () => {
    const rows: Awaited<ReturnType<typeof standIn>>[] = [];
    for (const n of [1, 2, 3, 4, 5]) rows.push(await standIn(`Worker ${n}`, `082123000${n}`));
    await withActor(ownerA, purpose, (dal) => dal.messages.removeStandIn(rows[0].id));
    await standIn("Worker 6", "0821230006");
    const kept = await withActor(ownerA, purpose, (dal) =>
      dal.unaudited.messageStandIn.findUnique({ where: { id: rows[0].id } }),
    );
    assert.ok(kept?.removedAt instanceof Date);
  });

  it("does not show parlour A's stand-ins to parlour B", async () => {
    await standIn("Lerato Mashego", "0821234567");
    const seen = await withActor(ownerB, purpose, (dal) => dal.messages.setup());
    assert.deepEqual(seen.standIns, []);
  });
});

describe("a member's number and consent", () => {
  it("refuses consent with no number, and a number that is not a mobile", async () => {
    const member = await enrol("A-MSG-1", "Kabelo Sithole");
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.members.setMessageContact(member.id, { phone: null, smsConsent: true, whatsappConsent: false }),
        ),
      /Record the number they gave/,
    );
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.members.setMessageContact(member.id, { phone: "015 000 0001", smsConsent: true, whatsappConsent: false }),
        ),
      /not a South African mobile number/,
    );
  });

  it("stores who recorded the consent, and keeps the number out of the audit trail", async () => {
    const member = await enrol("A-MSG-2", "Lerato Dlamini");
    const row = await withActor(ownerA, purpose, (dal) =>
      dal.members.setMessageContact(member.id, { phone: "082 555 0142", smsConsent: true, whatsappConsent: false }),
    );
    assert.equal(row.messagePhone, "+27825550142");
    assert.equal(row.messageConsentByUserId, USER_A.id);
    const trail = await withActor(ownerA, purpose, (dal) =>
      dal.unaudited.auditLog.findMany({ where: { entity: "Member", entityId: member.id, action: "UPDATE" } }),
    );
    assert.equal(trail.length, 1);
    assert.equal(JSON.stringify(trail[0].meta).includes("5550142"), false, "the number is in the audit trail");
  });

  it("holds a member who said stop, and saving their number again does not undo the stop", async () => {
    const member = await enrol("A-MSG-3", "Mpho Mokoena", "0825550143");
    await withActor(ownerA, purpose, (dal) => dal.members.stopMessages(member.id));
    await withActor(ownerA, purpose, (dal) =>
      dal.members.setMessageContact(member.id, { phone: "0825550143", smsConsent: false, whatsappConsent: true }),
    );
    const { lines } = await withActor(ownerA, purpose, (dal) => dal.messages.reminders(PERIOD));
    const line = lines.find((entry) => entry.memberId === member.id);
    assert.equal(line?.outcome === "HELD" && line.reason, "STOPPED");
  });

  it("enrols nobody when the number given at enrolment is refused", async () => {
    // What the enrol form does: the member and their number in one go.
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, async (dal) => {
          const created = await dal.members.create({
            membershipNo: "A-MSG-HALF",
            fullName: "Kabelo Sithole",
            monthlyPremiumCents: 15_000,
          });
          await dal.members.setMessageContact(created.id, {
            phone: "015 000 0001",
            smsConsent: true,
            whatsappConsent: false,
          });
        }),
      /not a South African mobile number/,
    );
    const onTheBook = await withActor(ownerA, purpose, (dal) =>
      dal.unaudited.member.count({ where: { membershipNo: "A-MSG-HALF" } }),
    );
    assert.equal(onTheBook, 0);
  });

  it("enrols a member with their number and what they agreed to, in one go", async () => {
    const member = await withActor(ownerA, purpose, async (dal) => {
      const created = await dal.members.create({
        membershipNo: "A-MSG-WHOLE",
        fullName: "Lerato Dlamini",
        monthlyPremiumCents: 15_000,
      });
      return dal.members.setMessageContact(created.id, {
        phone: "082 555 0199",
        smsConsent: false,
        whatsappConsent: true,
      });
    });
    assert.equal(member.messagePhone, "+27825550199");
    assert.equal(member.whatsappConsent, true);
    assert.equal(member.smsConsent, false);
    assert.equal(member.messageConsentByUserId, USER_A.id);
  });
});

describe("working out the reminders writes nothing", () => {
  it("lists who would be reminded and who is held, with one audit entry and no message", async () => {
    const ready = await enrol("A-MSG-4", "Kabelo Sithole", "0825550144");
    const noNumber = await enrol("A-MSG-5", "Lerato Dlamini");
    const before = await withActor(ownerA, purpose, (dal) => dal.unaudited.auditLog.count());

    const { lines, prepared } = await withActor(ownerA, purpose, (dal) => dal.messages.reminders(PERIOD));

    assert.equal(lines.find((line) => line.memberId === ready.id)?.outcome, "SEND");
    const held = lines.find((line) => line.memberId === noNumber.id);
    assert.equal(held?.outcome === "HELD" && held.reason, "NO_NUMBER");
    assert.deepEqual(prepared, []);
    const after = await withActor(ownerA, purpose, (dal) => dal.unaudited.auditLog.count());
    assert.equal(after - before, 1);
    assert.equal(await withActor(ownerA, purpose, (dal) => dal.unaudited.memberMessage.count()), 0);
  });

  it("holds a member with a claim open", async () => {
    const member = await enrol("A-MSG-6", "Mpho Mokoena", "0825550146");
    await withActor(ownerA, purpose, (dal) =>
      dal.members.openClaim(member.id, { slaDueAt: new Date(Date.now() + 86_400_000) }),
    );
    const { lines } = await withActor(ownerA, purpose, (dal) => dal.messages.reminders(PERIOD));
    const line = lines.find((entry) => entry.memberId === member.id);
    assert.equal(line?.outcome === "HELD" && line.reason, "CLAIM_OPEN");
  });
});

describe("a demonstration goes to workers and never to a member", () => {
  it("is refused until the mode is on, the wording is approved, and somebody is a stand-in", async () => {
    await enrol("A-MSG-7", "Kabelo Sithole", "0825550147");
    await assert.rejects(() => withActor(ownerA, purpose, (dal) => dal.messages.prepareDemonstration(PERIOD)), /switched off/);
    await withActor(ownerA, purpose, (dal) => dal.messages.saveSettings(demonstration));
    await assert.rejects(() => withActor(ownerA, purpose, (dal) => dal.messages.prepareDemonstration(PERIOD)), /approved the reminder's wording/);
    await withActor(ownerA, purpose, (dal) => dal.messages.saveTemplate("MISSED_PREMIUM", SUGGESTED_WORDING.MISSED_PREMIUM));
    await assert.rejects(() => withActor(ownerA, purpose, (dal) => dal.messages.prepareDemonstration(PERIOD)), /Add a worker as a stand-in/);
  });

  it("writes one message for each stand-in, to the stand-in's number, about a member by name", async () => {
    const first = await enrol("A-MSG-8", "Kabelo Sithole", "0825550148");
    await enrol("A-MSG-9", "Lerato Dlamini", "0825550149");
    await enrol("A-MSG-10", "Mpho Mokoena", "0825550150");
    await readyToDemonstrate();
    const worker = await standIn("Worker One", "0821230001");
    await standIn("Worker Two", "0821230002");

    const created = await withActor(ownerA, purpose, (dal) => dal.messages.prepareDemonstration(PERIOD));

    assert.equal(created.length, 2, "one for each stand-in, not one for each member");
    assert.deepEqual(created.map((row) => row.toPhone).sort(), ["+27821230001", "+27821230002"]);
    assert.ok(created.every((row) => row.demonstration && row.status === "WAITING"));
    assert.ok(created.every((row) => row.body.startsWith("DEMONSTRATION. ")));
    const toWorker = created.find((row) => row.standInId === worker.id);
    assert.equal(toWorker?.memberId, first.id);
    assert.match(toWorker?.body ?? "", /Kabelo Sithole, we have not received your premium of R 150\.00/);
    // Not one of them carries a member's number.
    for (const row of created) {
      assert.equal(["+27825550148", "+27825550149", "+27825550150"].includes(row.toPhone ?? ""), false);
    }
  });

  it("does not write the same member's reminder twice when it is prepared again", async () => {
    await enrol("A-MSG-11", "Kabelo Sithole", "0825550151");
    await readyToDemonstrate();
    await standIn("Worker One", "0821230001");
    const once = await withActor(ownerA, purpose, (dal) => dal.messages.prepareDemonstration(PERIOD));
    const twice = await withActor(ownerA, purpose, (dal) => dal.messages.prepareDemonstration(PERIOD));
    assert.equal(once.length, 1);
    assert.deepEqual(twice, []);
  });

  it("refuses, in the database, a demonstration addressed to any number but its stand-in's", async () => {
    const member = await enrol("A-MSG-12", "Kabelo Sithole", "0825550152");
    const worker = await standIn("Worker One", "0821230001");
    await assert.rejects(
      () =>
        withActor(ownerA, purpose, (dal) =>
          dal.unaudited.memberMessage.create({
            data: {
              tenantId: TENANT_A.id,
              memberId: member.id,
              kind: "MISSED_PREMIUM",
              period: PERIOD,
              channel: "WHATSAPP",
              // The member's own number, on a row that says demonstration.
              toPhone: "+27825550152",
              body: "DEMONSTRATION. wrong address",
              status: "WAITING",
              demonstration: true,
              standInId: worker.id,
            },
          }),
        ),
      /goes to its stand-in and to nobody else/,
    );
  });

  it("refuses, in the database, a live message in a DEMO parlour", async () => {
    const member = await enrol("A-MSG-13", "Kabelo Sithole", "0825550153");
    await setTenantKind(TENANT_A.id, "DEMO");
    try {
      await assert.rejects(
        () =>
          withActor(ownerA, purpose, (dal) =>
            dal.unaudited.memberMessage.create({
              data: {
                tenantId: TENANT_A.id,
                memberId: member.id,
                kind: "MISSED_PREMIUM",
                period: PERIOD,
                channel: "WHATSAPP",
                toPhone: "+27825550153",
                body: "a real reminder to somebody who does not exist",
                status: "WAITING",
                demonstration: false,
              },
            }),
          ),
        /DEMO parlour holds no live messages/,
      );
    } finally {
      await setTenantKind(TENANT_A.id, "LIVE");
    }
  });
});

describe("a recorded premium and its receipt", () => {
  const premium = { kind: "RECEIVED" as const, amountCents: 15_000, period: PERIOD, method: "CASH" as const };

  it("records the premium and writes no message while messages are off", async () => {
    const member = await enrol("A-MSG-14", "Kabelo Sithole", "0825550154");
    const event = await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(member.id, premium));
    assert.equal(event.amountCents, 15_000);
    assert.equal(await withActor(ownerA, purpose, (dal) => dal.unaudited.memberMessage.count()), 0);
  });

  it("writes the receipt to the worker who recorded it, when they are a stand-in", async () => {
    const member = await enrol("A-MSG-15", "Kabelo Sithole", "0825550155");
    await readyToDemonstrate();
    await standIn("Worker One", "0821230001");
    await standIn("Lerato Mashego", "0821230009", USER_A.id);

    const event = await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(member.id, premium));

    const messages = await withActor(ownerA, purpose, (dal) => dal.messages.forMember(member.id));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].kind, "PREMIUM_RECEIVED");
    assert.equal(messages[0].toPhone, "+27821230009");
    assert.equal(messages[0].standIn?.name, "Lerato Mashego");
    assert.equal(messages[0].premiumEventId, event.id);
    assert.match(messages[0].body, /^DEMONSTRATION\. .*Kabelo Sithole, we received R 150\.00/);
  });

  it("still records the premium in demonstration mode when nobody is a stand-in", async () => {
    const member = await enrol("A-MSG-16", "Kabelo Sithole", "0825550156");
    await readyToDemonstrate();
    const event = await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(member.id, premium));
    assert.ok(event.id);
    assert.equal(await withActor(ownerA, purpose, (dal) => dal.unaudited.memberMessage.count()), 0);
  });

  it("writes no receipt for a refund", async () => {
    const member = await enrol("A-MSG-17", "Kabelo Sithole", "0825550157");
    await readyToDemonstrate();
    await standIn("Worker One", "0821230001");
    await withActor(ownerA, purpose, (dal) => dal.members.recordPremium(member.id, premium));
    await withActor(ownerA, purpose, (dal) =>
      dal.members.recordPremium(member.id, { ...premium, kind: "REFUNDED" }),
    );
    const messages = await withActor(ownerA, purpose, (dal) => dal.messages.forMember(member.id));
    assert.equal(messages.length, 1);
  });
});
