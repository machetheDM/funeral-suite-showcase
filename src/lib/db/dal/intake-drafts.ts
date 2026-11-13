import type { IntakeDraft, IntakeSource, WhatsAppDirection, WhatsAppKind } from "@/generated/prisma/client";
import { FIELD_REFUSALS, fieldTapProblem, type FieldFirstCallInput } from "@/lib/field/run";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { refuseTabletClock } from "./shared";

export type IntakeDraftsDal = {
  /** Open drafts, newest first, with who saved each or took it on the tablet. */
  listOpen(): Promise<OpenDraft[]>;
  create(input: { source: IntakeSource; rawText: string }): Promise<IntakeDraft>;
  /**
   * A first call taken on the tablet, as a draft for the office to open a
   * case from. Never a case. The id was made on the tablet: sent again,
   * it is "already", not a second draft.
   */
  createFromField(input: FieldFirstCallInput): Promise<"stored" | "already">;
  /**
   * An open draft's words, for the model to read the names from
   * (src/lib/assistant/read-message.ts). Read here, not taken from the
   * page, so what is sent is what a person saved. A closed draft is refused.
   */
  textFor(id: string): Promise<string>;
  /** Links an open draft to a case. A closed draft cannot open a second one. */
  markAccepted(id: string, caseId: string): Promise<IntakeDraft>;
  discard(id: string): Promise<IntakeDraft>;
};

/** What Intake shows of one WhatsApp message on a draft. */
const OPEN_DRAFT_MESSAGE = {
  id: true,
  direction: true,
  kind: true,
  body: true,
  mediaId: true,
  contactNumber: true,
  profileName: true,
  lineId: true,
  sentAt: true,
  sentBy: { select: { name: true } },
} as const;

export type OpenDraftMessage = {
  id: string;
  direction: WhatsAppDirection;
  kind: WhatsAppKind;
  body: string | null;
  mediaId: string | null;
  contactNumber: string;
  profileName: string | null;
  lineId: string;
  sentAt: Date;
  sentBy: { name: string } | null;
};

export type OpenDraft = IntakeDraft & {
  createdBy: { name: string } | null;
  whatsAppMessages: OpenDraftMessage[];
};

export function makeIntakeDraftsDal(tx: TenantClient, actor: Actor, context: AccessContext): IntakeDraftsDal {
  return {
    async listOpen() {
      await assertRole(actor, context, CASE_FILE_ROLES, "IntakeDraft");
      const rows = await tx.intakeDraft.findMany({
        where: { status: "OPEN" },
        orderBy: { createdAt: "desc" },
        include: {
          createdBy: { select: { name: true } },
          // A draft from the parlour's WhatsApp: its messages and the
          // replies sent, in order, for the conversation on the page.
          whatsAppMessages: { orderBy: { sentAt: "asc" }, select: OPEN_DRAFT_MESSAGE },
        },
      });
      await record(tx, actor, context, "READ", "IntakeDraft", null, { count: rows.length });
      return rows;
    },
    async create(input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "IntakeDraft");
      const rawText = input.rawText.trim();
      if (!rawText) throw new Refusal("Paste the message before saving the draft.");
      const row = await tx.intakeDraft.create({
        data: {
          tenantId: actor.tenantId,
          source: input.source,
          rawText,
          createdByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "CREATE", "IntakeDraft", row.id, { source: input.source });
      return row;
    },
    async createFromField(input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "IntakeDraft");
      const problem = fieldTapProblem(input);
      if (problem) throw new Refusal(problem);
      refuseTabletClock(input.happenedAt);
      // When the call was taken, by the tablet's clock, checked above:
      // the office reads the draft in the order the calls came.
      const { count } = await tx.intakeDraft.createMany({
        data: [
          {
            id: input.id,
            tenantId: actor.tenantId,
            source: "FIELD",
            rawText: input.text.trim(),
            createdByUserId: actor.userId,
            createdAt: new Date(input.happenedAt),
          },
        ],
        skipDuplicates: true,
      });
      if (count === 0) {
        const existing = await tx.intakeDraft.findUnique({
          where: { id: input.id },
          select: { source: true, createdByUserId: true },
        });
        if (existing?.source === "FIELD" && existing.createdByUserId === actor.userId) return "already";
        throw new Refusal(FIELD_REFUSALS.notStored);
      }
      // The words of the call stay out of the trail, as a WhatsApp
      // draft's do: they name a family.
      await record(tx, actor, context, "CREATE", "IntakeDraft", input.id, { source: "FIELD", field: true });
      return "stored";
    },
    async textFor(id) {
      await assertRole(actor, context, CASE_FILE_ROLES, "IntakeDraft", id);
      const draft = await tx.intakeDraft.findUnique({ where: { id }, select: { status: true, rawText: true } });
      if (!draft || draft.status !== "OPEN") {
        throw new Refusal("That draft is no longer open.");
      }
      await record(tx, actor, context, "READ", "IntakeDraft", id);
      return draft.rawText;
    },
    async markAccepted(id, caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "IntakeDraft", id);
      const draft = await tx.intakeDraft.findUnique({ where: { id } });
      if (!draft || draft.status !== "OPEN") {
        throw new Refusal("That draft is no longer open.");
      }
      const linked = await tx.case.findUnique({ where: { id: caseId }, select: { id: true } });
      if (!linked) throw new Refusal("Case not found in this parlour.");
      const row = await tx.intakeDraft.update({
        where: { id },
        data: {
          status: "ACCEPTED",
          caseId,
          acceptedAt: new Date(),
          acceptedByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "UPDATE", "IntakeDraft", id, { caseId });
      return row;
    },
    async discard(id) {
      await assertRole(actor, context, CASE_FILE_ROLES, "IntakeDraft", id);
      const draft = await tx.intakeDraft.findUnique({ where: { id } });
      if (!draft || draft.status !== "OPEN") {
        throw new Refusal("That draft is no longer open.");
      }
      const row = await tx.intakeDraft.update({
        where: { id },
        data: { status: "DISCARDED", discardedAt: new Date() },
      });
      await record(tx, actor, context, "UPDATE", "IntakeDraft", id, { status: "DISCARDED" });
      return row;
    },
  };
}
