import { createHash, randomUUID } from "node:crypto";
import type { UserRole } from "@/generated/prisma/client";
import { previewBookImport, type BookImportPreview } from "@/lib/book-import";
import { parlourDayOf } from "@/lib/parlour-time";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";

/**
 * The paper book brought in from a spreadsheet (src/lib/book-import.ts
 * reads and checks it). The whole book is written at once, so it is the
 * owner's or an admin's to do, not every worker's at the desk.
 */
export const BOOK_IMPORT_ROLES: readonly UserRole[] = ["OWNER", "ADMIN"];

const TRIAL_REFUSED =
  "A trial parlour holds made-up people only, so a real book is not brought into it. Bring it in once the parlour is live.";

export type BookImportDal = {
  /**
   * Reads the sheet against the book as it is now. Writes nothing; one
   * audit entry says the book was read for it.
   */
  preview(sheet: string): Promise<BookImportPreview | { error: string }>;
  /**
   * Reads the sheet again against the book as it is at this moment, and
   * writes every policy that passes, all in one transaction, but only if
   * that is exactly the set of policies the person was shown. If anything
   * changed in between (somebody enrolled one of the numbers, a plan
   * stopped being offered), nothing is written and the person previews
   * again: what is written is what was looked at.
   */
  write(sheet: string, shown: { policies: readonly string[] }): Promise<BookImportWritten>;
};

export type BookImportWritten = {
  importId: string;
  policies: number;
  people: number;
  premiums: number;
};

/** The sheet's fingerprint, kept in the audit trail so the same file can be recognised. Never its words. */
export function sheetFingerprint(tenantId: string, sheet: string): string {
  return createHash("sha256").update(`${tenantId}\n${sheet}`).digest("hex").slice(0, 32);
}

async function readBook(tx: TenantClient) {
  const [members, plans] = await Promise.all([
    tx.member.findMany({ select: { membershipNo: true, fullName: true } }),
    tx.plan.findMany({ where: { retiredAt: null }, select: { id: true, name: true, monthlyPremiumCents: true } }),
  ]);
  return {
    today: parlourDayOf(new Date()),
    plans,
    onBook: new Map(members.map((member) => [member.membershipNo.replace(/\s+/g, "").toLowerCase(), member.fullName])),
  };
}

async function refuseTrial(tx: TenantClient, tenantId: string): Promise<void> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { kind: true } });
  if (tenant?.kind === "TRIAL") throw new Refusal(TRIAL_REFUSED);
}

export function makeBookImportDal(tx: TenantClient, actor: Actor, context: AccessContext): BookImportDal {
  return {
    async preview(sheet) {
      await assertRole(actor, context, BOOK_IMPORT_ROLES, "Member");
      await refuseTrial(tx, actor.tenantId);
      const book = await readBook(tx);
      // One entry for the look: the membership numbers on the book were read
      // to say which rows are on it already.
      await record(tx, actor, context, "READ", "Member", null, {
        count: book.onBook.size,
        book: true,
        for: "paper book import preview",
        sheet: sheetFingerprint(actor.tenantId, sheet),
      });
      return previewBookImport(sheet, book);
    },
    async write(sheet, shown) {
      await assertRole(actor, context, BOOK_IMPORT_ROLES, "Member");
      await refuseTrial(tx, actor.tenantId);
      const preview = previewBookImport(sheet, await readBook(tx));
      if ("error" in preview) throw new Refusal(preview.error);
      const now = preview.policies.map((policy) => policy.membershipNo).sort();
      const then = [...shown.policies].sort();
      if (now.length !== then.length || now.some((number, index) => number !== then[index])) {
        throw new Refusal("The book changed since the preview, so nothing was written. Look at the preview again.");
      }
      if (preview.policies.length === 0) throw new Refusal("There is nothing in this sheet to bring in.");

      const importId = randomUUID();
      const members = preview.policies.map((policy) => ({ id: randomUUID(), policy }));
      // createMany, not a create a row: a book of four hundred policies is
      // thousands of rows, and one transaction of thousands of round trips
      // outlasts the database's time limit for one.
      await tx.member.createMany({
        data: members.map(({ id, policy }) => ({
          id,
          tenantId: actor.tenantId,
          membershipNo: policy.membershipNo,
          fullName: policy.fullName,
          monthlyPremiumCents: policy.monthlyPremiumCents,
          planId: policy.planId,
          coverStartedOn: policy.coverStartedOn ? new Date(`${policy.coverStartedOn}T00:00:00Z`) : null,
        })),
      });
      const dependants = members.flatMap(({ id, policy }) =>
        policy.dependants.map((person) => ({
          id: randomUUID(),
          tenantId: actor.tenantId,
          memberId: id,
          fullName: person.fullName,
          relation: person.relation,
        })),
      );
      if (dependants.length > 0) await tx.dependant.createMany({ data: dependants });
      // The months the paper book says are paid, each its own event, as at
      // the desk. No receipt is placed or sent: the member was given one on
      // paper when they paid, and a message about a month long gone reads
      // as a mistake.
      const premiums = members.flatMap(({ id, policy }) =>
        policy.months.map((period) => ({
          id: randomUUID(),
          tenantId: actor.tenantId,
          memberId: id,
          kind: "RECEIVED" as const,
          amountCents: policy.monthlyPremiumCents,
          period,
          method: "OTHER" as const,
          recordedByUserId: actor.userId,
        })),
      );
      if (premiums.length > 0) await tx.premiumEvent.createMany({ data: premiums });

      // Every row in the trail, as if added at the desk, each naming the
      // import it came from, so "who added this member" still has an answer.
      const trail = (entity: string, entityId: string, meta: Record<string, string>) => ({
        tenantId: actor.tenantId,
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "CREATE" as const,
        entity,
        entityId,
        route: context.route ?? null,
        purpose: context.purpose,
        meta: { ...meta, import: importId },
      });
      await tx.auditLog.createMany({
        data: [
          ...members.map(({ id, policy }) => trail("Member", id, policy.planId ? { planId: policy.planId } : {})),
          ...dependants.map((person) => trail("Dependant", person.id, {})),
          ...premiums.map((premium) => trail("PremiumEvent", premium.id, { period: premium.period, kind: "RECEIVED", fromPaper: "true" })),
        ],
      });
      await record(tx, actor, context, "CREATE", "Member", null, {
        import: importId,
        sheet: sheetFingerprint(actor.tenantId, sheet),
        policies: members.length,
        people: members.length + dependants.length,
        premiums: premiums.length,
      });
      return { importId, policies: members.length, people: members.length + dependants.length, premiums: premiums.length };
    },
  };
}
