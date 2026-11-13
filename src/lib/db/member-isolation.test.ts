/**
 * Two members in one parlour, and a member in another. Every test here is a
 * way a member reading their own cover on their own phone could end up
 * reading somebody else's.
 *
 *   npx tsx --test src/lib/db/member-isolation.test.ts
 *
 * Raw SQL as app_member, the way withMember runs (member-dal.ts), because
 * the boundary is policies in a migration and only the database can show
 * them holding. rls-isolation.test.ts does the same for parlours; this is
 * the narrower boundary inside one.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import {
  TENANT_A,
  TENANT_B,
  MEMBER_A,
  MEMBER_A2,
  MEMBER_B,
  USER_A,
  addFixtureMember,
  appPool,
  asMember,
  asOperator,
  asTenant,
  clearFixtures,
  closeAdminPool,
  openMemberApp,
  placeFixtureReceipt,
  saveFixtureTemplate,
  seedTwoTenants,
} from "./test-support";

/** Raised for a missing privilege, and for a row that fails WITH CHECK. */
const INSUFFICIENT_PRIVILEGE = "42501";
/** Raised when a foreign key finds nothing to point at. */
const FOREIGN_KEY_VIOLATION = "23503";

type Papers = { dependant: string; premium: string; certificate: string; statement: string };

let app: Pool;
const papers: Record<string, Papers> = {};

/** One of everything a member may read, for one member. */
async function seedPapers(tenantId: string, memberId: string, name: string): Promise<Papers> {
  return asOperator(tenantId, async (q) => {
    const one = async (sql: string, params: unknown[]) => (await q(sql, params)).rows[0].id as string;
    return {
      dependant: await one(
        `INSERT INTO "Dependant" (id, "tenantId", "memberId", "fullName", relation)
         VALUES (gen_random_uuid(), $1, $2, $3, 'CHILD') RETURNING id`,
        [tenantId, memberId, `Child of ${name}`],
      ),
      premium: await one(
        `INSERT INTO "PremiumEvent" (id, "tenantId", "memberId", kind, "amountCents", period, method)
         VALUES (gen_random_uuid(), $1, $2, 'RECEIVED', 15000, '2026-09', 'CASH') RETURNING id`,
        [tenantId, memberId],
      ),
      certificate: await one(
        `INSERT INTO "Certificate" (id, "tenantId", "memberId", token, snapshot)
         VALUES (gen_random_uuid(), $1, $2, gen_random_uuid()::text, '{}'::jsonb) RETURNING id`,
        [tenantId, memberId],
      ),
      statement: await one(
        `INSERT INTO "MemberStatement" (id, "tenantId", "memberId", period, snapshot)
         VALUES (gen_random_uuid(), $1, $2, '2026-09', '{}'::jsonb) RETURNING id`,
        [tenantId, memberId],
      ),
    };
  });
}

before(async () => {
  app = appPool();
  await seedTwoTenants();
  await addFixtureMember(TENANT_A.id, { id: MEMBER_A2, no: "A-0002", name: "Lindiwe Mokoena" });
  papers.A = await seedPapers(TENANT_A.id, MEMBER_A, "Thandi Mokoena");
  papers.A2 = await seedPapers(TENANT_A.id, MEMBER_A2, "Lindiwe Mokoena");
  papers.B = await seedPapers(TENANT_B.id, MEMBER_B, "Sipho Ndlovu");
});

after(async () => {
  await clearFixtures();
  await closeAdminPool();
  await app.end();
});

async function refused(run: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(run, (error: { code?: string }) => {
    assert.equal(error.code, code);
    return true;
  });
}

describe("a member reading their own cover", () => {
  it("shows a member their own row and nobody else's, even in their own parlour", async () => {
    const names = await asMember(app, TENANT_A.id, MEMBER_A, async (q) => {
      const { rows } = await q(`SELECT "fullName" FROM "Member" ORDER BY "fullName"`);
      return rows.map((r) => r.fullName);
    });
    assert.deepEqual(names, ["Thandi Mokoena"]);
  });

  it("shows a member only their own dependants, premiums and papers, with no filter in the query", async () => {
    const seen = await asMember(app, TENANT_A.id, MEMBER_A, async (q) => ({
      dependants: (await q(`SELECT id FROM "Dependant"`)).rows.map((r) => r.id),
      premiums: (await q(`SELECT id FROM "PremiumEvent"`)).rows.map((r) => r.id),
      certificates: (await q(`SELECT id FROM "Certificate"`)).rows.map((r) => r.id),
      statements: (await q(`SELECT id FROM "MemberStatement"`)).rows.map((r) => r.id),
    }));
    assert.deepEqual(seen, {
      dependants: [papers.A.dependant],
      premiums: [papers.A.premium],
      certificates: [papers.A.certificate],
      statements: [papers.A.statement],
    });
  });

  it("returns nothing for another member's dependant, premium, certificate or statement fetched by id", async () => {
    const found = await asMember(app, TENANT_A.id, MEMBER_A, async (q) => [
      (await q(`SELECT id FROM "Dependant" WHERE id = $1`, [papers.A2.dependant])).rowCount,
      (await q(`SELECT id FROM "PremiumEvent" WHERE id = $1`, [papers.A2.premium])).rowCount,
      (await q(`SELECT id FROM "Certificate" WHERE id = $1`, [papers.A2.certificate])).rowCount,
      (await q(`SELECT id FROM "MemberStatement" WHERE id = $1`, [papers.A2.statement])).rowCount,
    ]);
    assert.deepEqual(found, [0, 0, 0, 0]);
  });

  it("returns nothing at all when the member's id is not set, rather than the whole parlour", async () => {
    const counts = await asMember(app, TENANT_A.id, null, async (q) => [
      (await q(`SELECT 1 FROM "Member"`)).rowCount,
      (await q(`SELECT 1 FROM "Dependant"`)).rowCount,
      (await q(`SELECT 1 FROM "PremiumEvent"`)).rowCount,
    ]);
    assert.deepEqual(counts, [0, 0, 0]);
  });

  it("returns nothing when the member's id belongs to another parlour", async () => {
    const counts = await asMember(app, TENANT_A.id, MEMBER_B, async (q) => [
      (await q(`SELECT 1 FROM "Member"`)).rowCount,
      (await q(`SELECT 1 FROM "PremiumEvent"`)).rowCount,
    ]);
    assert.deepEqual(counts, [0, 0]);
  });

  it("returns nothing when the parlour is not set, even with a member named", async () => {
    const count = await asMember(app, null, MEMBER_A, async (q) => (await q(`SELECT 1 FROM "Member"`)).rowCount);
    assert.equal(count, 0);
  });

  it("shows the parlour's letterhead, which is about the parlour and not a person", async () => {
    await asOperator(TENANT_A.id, (q) =>
      q(
        `INSERT INTO "TenantBranding" ("id", "tenantId", "legalName", "address", "phone", "updatedAt")
         VALUES (gen_random_uuid(), $1, 'Test Parlour A (Pty) Ltd', '1 Main Road', '015 000 0000', now())
         ON CONFLICT ("tenantId") DO NOTHING`,
        [TENANT_A.id],
      ),
    );
    const names = await asMember(app, TENANT_A.id, MEMBER_A, async (q) =>
      (await q(`SELECT "legalName" FROM "TenantBranding"`)).rows.map((r) => r.legalName),
    );
    assert.deepEqual(names, ["Test Parlour A (Pty) Ltd"]);
  });
});

describe("what a member's role may not do", () => {
  for (const table of [
    "Case",
    "User",
    "Session",
    "Tenant",
    "MemberAccessCode",
    "MemberDevice",
    "MemberSession",
    "MemberCall",
  ]) {
    it(`refuses a member the ${table} table outright`, async () => {
      await refused(
        asMember(app, TENANT_A.id, MEMBER_A, (q) => q(`SELECT 1 FROM "${table}" LIMIT 1`)),
        INSUFFICIENT_PRIVILEGE,
      );
    });
  }

  it("refuses a member a change to their own name", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) =>
        q(`UPDATE "Member" SET "fullName" = 'Changed' WHERE id = $1`, [MEMBER_A]),
      ),
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it("refuses a member a premium they record themselves", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) =>
        q(
          `INSERT INTO "PremiumEvent" (id, "tenantId", "memberId", kind, "amountCents", period, method)
           VALUES (gen_random_uuid(), $1, $2, 'RECEIVED', 99900, '2026-10', 'CASH')`,
          [TENANT_A.id, MEMBER_A],
        ),
      ),
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it("refuses a member removing a person from their cover", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) => q(`DELETE FROM "Dependant" WHERE id = $1`, [papers.A.dependant])),
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it("cannot run any sign-in lookup", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) => q(`SELECT * FROM app_lookup_member_session('x')`)),
      INSUFFICIENT_PRIVILEGE,
    );
  });
});

describe("the audit trail, written by a member", () => {
  it("records a member's read as that member", async () => {
    const id = await asMember(app, TENANT_A.id, MEMBER_A, async (q) => {
      const { rows } = await q(
        `INSERT INTO "AuditLog" (id, "tenantId", "actorMemberId", action, entity, "entityId", purpose)
         VALUES (gen_random_uuid(), $1, $2, 'READ', 'Member', $2, 'test') RETURNING id`,
        [TENANT_A.id, MEMBER_A],
      );
      return rows[0].id;
    });
    assert.ok(id);
  });

  it("refuses an entry written under another member's id", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) =>
        q(
          `INSERT INTO "AuditLog" (id, "tenantId", "actorMemberId", action, entity, purpose)
           VALUES (gen_random_uuid(), $1, $2, 'READ', 'Member', 'test')`,
          [TENANT_A.id, MEMBER_A2],
        ),
      ),
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it("refuses an entry written as a staff user", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) =>
        q(
          `INSERT INTO "AuditLog" (id, "tenantId", "actorId", "actorEmail", action, entity, purpose)
           VALUES (gen_random_uuid(), $1, $2, 'owner@test-parlour-a.invalid', 'READ', 'Member', 'test')`,
          [TENANT_A.id, USER_A.id],
        ),
      ),
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it("shows a member only their own entries, never the office's reads of their file", async () => {
    await asTenant(app, TENANT_A.id, (q) =>
      q(
        `INSERT INTO "AuditLog" (id, "tenantId", "actorId", "actorEmail", action, entity, "entityId", purpose)
         VALUES (gen_random_uuid(), $1, $2, $3, 'READ', 'Member', $4, 'staff read')`,
        [TENANT_A.id, USER_A.id, USER_A.email, MEMBER_A],
      ),
    );
    const actors = await asMember(app, TENANT_A.id, MEMBER_A, async (q) =>
      (await q(`SELECT DISTINCT "actorMemberId" FROM "AuditLog"`)).rows.map((r) => r.actorMemberId),
    );
    assert.deepEqual(actors, [MEMBER_A]);
  });

  it("can never change an entry, even its own", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) => q(`UPDATE "AuditLog" SET purpose = 'changed'`)),
      INSUFFICIENT_PRIVILEGE,
    );
  });
});

describe("the application's own role, beside the member's", () => {
  it("still shows staff every member in the parlour", async () => {
    // If app_user inherited app_member, the member policies would bind
    // staff too, and the book would show nobody.
    const names = await asTenant(app, TENANT_A.id, async (q) =>
      (await q(`SELECT "fullName" FROM "Member" ORDER BY "fullName"`)).rows.map((r) => r.fullName),
    );
    assert.deepEqual(names, ["Lindiwe Mokoena", "Thandi Mokoena"]);
  });

  it("runs as app_member inside, and the connection is app_user again afterwards", async () => {
    const single = appPool();
    single.options.max = 1;
    try {
      const inside = await asMember(single, TENANT_A.id, MEMBER_A, async (q) => (await q(`SELECT current_user AS who`)).rows[0].who);
      const { rows } = await single.query(
        `SELECT current_user AS who, current_setting('app.member_id', true) AS member`,
      );
      assert.equal(inside, "app_member");
      assert.equal(rows[0].who, "app_user");
      assert.ok(!rows[0].member, "the member id outlived its transaction");
    } finally {
      await single.end();
    }
  });
});

describe("rows that name a member", () => {
  it("refuses, in the database, a code naming another parlour's member", async () => {
    // Row-level security sees only tenantId, which is A's. The foreign key
    // on the pair is what knows MEMBER_B is not A's to name.
    await refused(
      asTenant(app, TENANT_A.id, (q) =>
        q(
          `INSERT INTO "MemberAccessCode" (id, "tenantId", "memberId", "codeHash", "issuedByUserId", "expiresAt")
           VALUES (gen_random_uuid(), $1, $2, 'cross-parlour', $3, now() + interval '1 day')`,
          [TENANT_A.id, MEMBER_B, USER_A.id],
        ),
      ),
      FOREIGN_KEY_VIOLATION,
    );
  });

  it("refuses a session naming one member and another member's phone", async () => {
    await refused(
      asTenant(app, TENANT_A.id, async (q) => {
        const code = await q(
          `INSERT INTO "MemberAccessCode" (id, "tenantId", "memberId", "codeHash", "issuedByUserId", "expiresAt", "usedAt")
           VALUES (gen_random_uuid(), $1, $2, 'session-cross', $3, now() + interval '1 day', now()) RETURNING id`,
          [TENANT_A.id, MEMBER_A, USER_A.id],
        );
        const device = await q(
          `INSERT INTO "MemberDevice" (id, "tenantId", "memberId", "accessCodeId", "tokenHash", "pinHash", "expiresAt")
           VALUES (gen_random_uuid(), $1, $2, $3, 'session-cross-device', '$argon2id$v=19$m=65536,t=3,p=4$x$y', now() + interval '1 day')
           RETURNING id`,
          [TENANT_A.id, MEMBER_A, code.rows[0].id],
        );
        await q(
          `INSERT INTO "MemberSession" (id, "tenantId", "memberId", "deviceId", "tokenHash", "expiresAt")
           VALUES (gen_random_uuid(), $1, $2, $3, 'session-cross-session', now() + interval '1 hour')`,
          [TENANT_A.id, MEMBER_A2, device.rows[0].id],
        );
      }),
      FOREIGN_KEY_VIOLATION,
    );
  });

  it("refuses a PIN stored as anything but argon2id", async () => {
    await refused(
      asTenant(app, TENANT_A.id, async (q) => {
        const code = await q(
          `INSERT INTO "MemberAccessCode" (id, "tenantId", "memberId", "codeHash", "issuedByUserId", "expiresAt", "usedAt")
           VALUES (gen_random_uuid(), $1, $2, 'plain-pin', $3, now() + interval '1 day', now()) RETURNING id`,
          [TENANT_A.id, MEMBER_A, USER_A.id],
        );
        await q(
          `INSERT INTO "MemberDevice" (id, "tenantId", "memberId", "accessCodeId", "tokenHash", "pinHash", "expiresAt")
           VALUES (gen_random_uuid(), $1, $2, $3, 'plain-pin-device', '482915', now() + interval '1 day')`,
          [TENANT_A.id, MEMBER_A, code.rows[0].id],
        );
      }),
      "23514",
    );
  });

  it("refuses a second open code for one member", async () => {
    await refused(
      asTenant(app, TENANT_A.id, async (q) => {
        for (const hash of ["open-one", "open-two"]) {
          await q(
            `INSERT INTO "MemberAccessCode" (id, "tenantId", "memberId", "codeHash", "issuedByUserId", "expiresAt")
             VALUES (gen_random_uuid(), $1, $2, $3, $4, now() + interval '1 day')`,
            [TENANT_A.id, MEMBER_A2, hash, USER_A.id],
          );
        }
      }),
      "23505",
    );
  });
});

describe("a member's inbox", () => {
  // The one table beside a member's book that their pages read: a copy of
  // each receipt placed for them. Its neighbours hold stand-ins' numbers
  // and push addresses, and the role holds nothing on them at all.
  const inbox: Record<string, string> = {};

  before(async () => {
    const closeA = await openMemberApp(TENANT_A.id);
    const closeB = await openMemberApp(TENANT_B.id);
    try {
      for (const [tenantId, memberId, key] of [
        [TENANT_A.id, MEMBER_A, "A"],
        [TENANT_A.id, MEMBER_A2, "A2"],
        [TENANT_B.id, MEMBER_B, "B"],
      ] as const) {
        await asOperator(tenantId, (q) =>
          q(`UPDATE "Member" SET "monthlyPremiumCents" = 15000 WHERE "id" = $1`, [memberId]),
        );
        await saveFixtureTemplate(tenantId, "PREMIUM_RECEIVED", "{parlour}: {name}, we received {amount} for {month}.");
        // The premium each member already has, so the papers above still
        // show exactly one.
        const placed = await placeFixtureReceipt(tenantId, memberId, { premiumEventId: papers[key].premium });
        inbox[key] = placed.inboxItemId;
      }
    } finally {
      await closeA();
      await closeB();
    }
  });

  const seen = (tenantId: string, memberId: string) =>
    asMember(app, tenantId, memberId, async (q) =>
      (await q(`SELECT id FROM "MemberInboxItem" ORDER BY id`)).rows.map((r) => r.id),
    );

  it("a member reads their own inbox and nobody else's, in their parlour or the next", async () => {
    assert.deepEqual(await seen(TENANT_A.id, MEMBER_A), [inbox.A]);
    assert.deepEqual(await seen(TENANT_A.id, MEMBER_A2), [inbox.A2]);
    assert.deepEqual(await seen(TENANT_B.id, MEMBER_B), [inbox.B]);
    // A1's item asked for by id, by everybody who is not A1.
    for (const [tenantId, memberId] of [
      [TENANT_A.id, MEMBER_A2],
      [TENANT_B.id, MEMBER_B],
      [TENANT_A.id, MEMBER_B],
      [TENANT_A.id, null],
    ] as const) {
      const found = await asMember(app, tenantId, memberId, async (q) =>
        (await q(`SELECT id FROM "MemberInboxItem" WHERE id = $1`, [inbox.A])).rowCount,
      );
      assert.equal(found, 0, `${memberId ?? "nobody"} in ${tenantId} read A1's inbox`);
    }
  });

  it("a member's pages hold nothing on the message record, the permissions or the attempts", async () => {
    for (const table of ["MemberMessage", "MemberPushSubscription", "MemberPushAttempt"]) {
      await refused(
        asMember(app, TENANT_A.id, MEMBER_A, (q) => q(`SELECT 1 FROM "${table}" LIMIT 1`)),
        INSUFFICIENT_PRIVILEGE,
      );
    }
  });

  it("a member's pages cannot place, change or remove an inbox item", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) =>
        q(
          `INSERT INTO "MemberInboxItem" ("id", "tenantId", "memberId", "messageId", "kind", "period", "body",
             "templateId", "templateApprovedAt", "templateSha256")
           SELECT gen_random_uuid(), "tenantId", "memberId", "messageId", "kind", "period", 'Words of my own.',
             "templateId", "templateApprovedAt", "templateSha256"
           FROM "MemberInboxItem" WHERE id = $1`,
          [inbox.A],
        ),
      ),
      INSUFFICIENT_PRIVILEGE,
    );
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) =>
        q(`UPDATE "MemberInboxItem" SET "body" = 'Words of my own.' WHERE id = $1`, [inbox.A]),
      ),
      INSUFFICIENT_PRIVILEGE,
    );
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) => q(`DELETE FROM "MemberInboxItem" WHERE id = $1`, [inbox.A])),
      INSUFFICIENT_PRIVILEGE,
    );
  });
});

describe("a member's claims and the parlour's plans", () => {
  // A claim for each member, decided for one of them, and plans in both
  // parlours, one of A's retired. A member reads the status and dates of
  // their own claims; what a person at the parlour wrote, who decided, the
  // parlour's own deadline and the funeral file stay the office's.
  const claims: Record<string, string> = {};
  const plans: Record<string, string> = {};

  before(async () => {
    const claim = (tenantId: string, memberId: string, decided: boolean) =>
      asOperator(tenantId, async (q) => {
        const { rows } = await q(
          `INSERT INTO "Claim" ("id", "tenantId", "memberId", "openedAt", "slaDueAt", "status",
                                "decidedAt", "decidedByUserId", "basis")
           SELECT gen_random_uuid(), $1, $2, app_now_utc() - interval '90 days', app_now_utc() - interval '83 days',
                  ${decided ? `'DECLINED', app_now_utc() - interval '89 days', u."id", 'Written for the underwriter.'` : `'OPEN', NULL, NULL, NULL`}
             FROM "User" u WHERE u."tenantId" = $1 ORDER BY u."createdAt", u."id" LIMIT 1
           RETURNING "id"`,
          [tenantId, memberId],
        );
        return rows[0].id as string;
      });
    claims.A = await claim(TENANT_A.id, MEMBER_A, true);
    claims.A2 = await claim(TENANT_A.id, MEMBER_A2, false);
    claims.B = await claim(TENANT_B.id, MEMBER_B, false);

    const plan = (tenantId: string, name: string, tier: string, retire = false) =>
      asOperator(tenantId, async (q) => {
        const { rows } = await q(
          `INSERT INTO "Plan" ("id", "tenantId", "name", "tier", "monthlyPremiumCents", "benefits")
           VALUES (gen_random_uuid(), $1, $2, $3::"PlanTier", 15000, ARRAY['Standard coffin']) RETURNING "id"`,
          [tenantId, name, tier],
        );
        if (retire) await q(`UPDATE "Plan" SET "retiredAt" = app_now_utc() WHERE "id" = $1`, [rows[0].id]);
        return rows[0].id as string;
      });
    plans.A = await plan(TENANT_A.id, "Silver", "SILVER");
    plans.Aold = await plan(TENANT_A.id, "Bronze", "BRONZE", true);
    plans.B = await plan(TENANT_B.id, "Gold", "GOLD");
  });

  const SIX = `"id", "tenantId", "memberId", "openedAt", "status", "decidedAt"`;

  it("a member reads their own claims' status and dates, and never another member's", async () => {
    const seen = (tenantId: string, memberId: string) =>
      asMember(app, tenantId, memberId, async (q) =>
        (await q(`SELECT ${SIX} FROM "Claim"`)).rows.map((r) => ({ id: r.id, status: r.status })),
      );
    assert.deepEqual(await seen(TENANT_A.id, MEMBER_A), [{ id: claims.A, status: "DECLINED" }]);
    assert.deepEqual(await seen(TENANT_A.id, MEMBER_A2), [{ id: claims.A2, status: "OPEN" }]);
    assert.deepEqual(await seen(TENANT_B.id, MEMBER_B), [{ id: claims.B, status: "OPEN" }]);
    // A1's claim asked for by id, by everybody who is not A1.
    for (const [tenantId, memberId] of [
      [TENANT_A.id, MEMBER_A2],
      [TENANT_B.id, MEMBER_B],
      [TENANT_A.id, MEMBER_B],
      [TENANT_A.id, null],
    ] as const) {
      const found = await asMember(app, tenantId, memberId, async (q) =>
        (await q(`SELECT "id" FROM "Claim" WHERE "id" = $1`, [claims.A])).rowCount,
      );
      assert.equal(found, 0, `${memberId ?? "nobody"} in ${tenantId} read A1's claim`);
    }
  });

  it("a member is refused the basis, who decided, the deadline and the funeral case of their own claim", async () => {
    for (const column of ["basis", "decidedByUserId", "slaDueAt", "caseId", "createdAt"]) {
      await refused(
        asMember(app, TENANT_A.id, MEMBER_A, (q) => q(`SELECT "${column}" FROM "Claim" WHERE "id" = $1`, [claims.A])),
        INSUFFICIENT_PRIVILEGE,
      );
    }
    // Asking for every column is asking for those too.
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) => q(`SELECT * FROM "Claim"`)),
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it("a member's pages cannot open, decide or remove a claim", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) =>
        q(
          `INSERT INTO "Claim" ("id", "tenantId", "memberId", "slaDueAt") VALUES (gen_random_uuid(), $1, $2, now())`,
          [TENANT_A.id, MEMBER_A],
        ),
      ),
      INSUFFICIENT_PRIVILEGE,
    );
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A2, (q) => q(`UPDATE "Claim" SET "status" = 'APPROVED' WHERE "id" = $1`, [claims.A2])),
      INSUFFICIENT_PRIVILEGE,
    );
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A2, (q) => q(`DELETE FROM "Claim" WHERE "id" = $1`, [claims.A2])),
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it("a member reads their own parlour's plans, retired ones too, and none of another parlour's", async () => {
    const seen = (tenantId: string, memberId: string) =>
      asMember(app, tenantId, memberId, async (q) =>
        (await q(`SELECT "id" FROM "Plan" ORDER BY "name"`)).rows.map((r) => r.id),
      );
    // Retired too: a member on a plan the parlour has stopped offering still
    // reads what it includes.
    assert.deepEqual(await seen(TENANT_A.id, MEMBER_A), [plans.Aold, plans.A]);
    assert.deepEqual(await seen(TENANT_A.id, MEMBER_A2), [plans.Aold, plans.A]);
    assert.deepEqual(await seen(TENANT_B.id, MEMBER_B), [plans.B]);
    const crossed = await asMember(app, TENANT_A.id, MEMBER_A, async (q) =>
      (await q(`SELECT "id" FROM "Plan" WHERE "id" = $1`, [plans.B])).rowCount,
    );
    assert.equal(crossed, 0);
  });

  it("a member's pages cannot add, change or retire a plan", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) =>
        q(
          `INSERT INTO "Plan" ("id", "tenantId", "name", "tier", "monthlyPremiumCents")
           VALUES (gen_random_uuid(), $1, 'My own plan', 'PLATINUM', 100)`,
          [TENANT_A.id],
        ),
      ),
      INSUFFICIENT_PRIVILEGE,
    );
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) => q(`UPDATE "Plan" SET "retiredAt" = now() WHERE "id" = $1`, [plans.A])),
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it("a member's pages cannot put themselves on a plan", async () => {
    await refused(
      asMember(app, TENANT_A.id, MEMBER_A, (q) => q(`UPDATE "Member" SET "planId" = $2 WHERE "id" = $1`, [MEMBER_A, plans.A])),
      INSUFFICIENT_PRIVILEGE,
    );
  });
});
