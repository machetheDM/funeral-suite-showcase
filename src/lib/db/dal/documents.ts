import type { Document } from "@/generated/prisma/client";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";

export type DocumentsDal = {
  byId(id: string): Promise<Document | null>;
  listForCase(caseId: string): Promise<Document[]>;
};

export function makeDocumentsDal(tx: TenantClient, actor: Actor, context: AccessContext): DocumentsDal {
  return {
    async byId(id) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Document", id);
      const row = await tx.document.findUnique({ where: { id } });
      await record(tx, actor, context, "READ", "Document", id, {
        found: row !== null,
      });
      return row;
    },
    async listForCase(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Document", caseId);
      const rows = await tx.document.findMany({
        where: { caseId },
        orderBy: { issuedAt: "desc" },
      });
      await record(tx, actor, context, "READ", "Document", null, {
        caseId,
        count: rows.length,
      });
      return rows;
    },
  };
}
