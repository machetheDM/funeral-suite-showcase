import type { WhatsAppKind } from "@/generated/prisma/client";
import { Refusal } from "@/lib/refusal";
import { REPLY_WINDOW_CLOSED, replyWindowOpen } from "@/lib/whatsapp/reply";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";

/**
 * The parlour's own WhatsApp number (src/lib/whatsapp, migration
 * 20261029120000). Messages arrive through the webhook, outside this
 * layer; here a person replies to one, as written, and plays a voice
 * note. Nothing is sent that a person did not write and press Send on.
 */
export type WhatsAppDal = {
  /**
   * Who a reply to this open draft goes to, and from which of the
   * parlour's numbers: the number that wrote, while WhatsApp still allows
   * a reply (REPLY_WINDOW_HOURS after their last message). Recorded as
   * an EXPORT before anything is sent: the words leave the building.
   */
  replyTo(draftId: string): Promise<{ lineId: string; to: string }>;
  /** A reply Meta accepted, kept with Meta's id for it and who sent it. */
  recordReply(input: { draftId: string; lineId: string; to: string; body: string; providerMessageId: string }): Promise<void>;
  /** Meta's id for a voice note, photo or document that arrived, to fetch it for a person who pressed Play. */
  mediaFor(messageId: string): Promise<{ mediaId: string; mediaType: string | null; kind: WhatsAppKind }>;
};

export function makeWhatsAppDal(tx: TenantClient, actor: Actor, context: AccessContext): WhatsAppDal {
  return {
    async replyTo(draftId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "WhatsAppMessage", draftId);
      const draft = await tx.intakeDraft.findUnique({ where: { id: draftId }, select: { status: true } });
      if (!draft || draft.status !== "OPEN") throw new Refusal("That draft is no longer open.");
      const last = await tx.whatsAppMessage.findFirst({
        where: { intakeDraftId: draftId, direction: "IN" },
        orderBy: { sentAt: "desc" },
        select: { lineId: true, contactNumber: true },
      });
      if (!last) throw new Refusal("This draft did not come from the parlour's WhatsApp, so there is nobody to reply to there.");
      // The window is counted from their last message to this number from
      // anywhere, not only this draft: it is WhatsApp's rule about them.
      const latest = await tx.whatsAppMessage.findFirst({
        where: { lineId: last.lineId, contactNumber: last.contactNumber, direction: "IN" },
        orderBy: { sentAt: "desc" },
        select: { sentAt: true },
      });
      if (!latest || !replyWindowOpen(latest.sentAt, new Date())) throw new Refusal(REPLY_WINDOW_CLOSED);
      await record(tx, actor, context, "EXPORT", "WhatsAppMessage", null, { reply: true, intakeDraftId: draftId });
      return { lineId: last.lineId, to: last.contactNumber };
    },
    async recordReply(input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "WhatsAppMessage", input.draftId);
      const row = await tx.whatsAppMessage.create({
        data: {
          tenantId: actor.tenantId,
          intakeDraftId: input.draftId,
          direction: "OUT",
          providerMessageId: input.providerMessageId,
          lineId: input.lineId,
          contactNumber: input.to,
          kind: "TEXT",
          body: input.body,
          sentAt: new Date(),
          sentByUserId: actor.userId,
        },
        select: { id: true },
      });
      await record(tx, actor, context, "CREATE", "WhatsAppMessage", row.id, { direction: "OUT", intakeDraftId: input.draftId });
    },
    async mediaFor(messageId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "WhatsAppMessage", messageId);
      const row = await tx.whatsAppMessage.findUnique({
        where: { id: messageId },
        select: { mediaId: true, mediaType: true, kind: true, direction: true },
      });
      if (!row || row.direction !== "IN" || !row.mediaId) throw new Refusal("There is nothing to play for that message.");
      await record(tx, actor, context, "READ", "WhatsAppMessage", messageId, { media: row.kind });
      return { mediaId: row.mediaId, mediaType: row.mediaType, kind: row.kind };
    },
  };
}
