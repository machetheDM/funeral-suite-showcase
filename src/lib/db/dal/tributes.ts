import { randomBytes } from "node:crypto";
import type { TributeDraft, TributePage } from "@/generated/prisma/client";
import { askedByProblem } from "@/lib/parlour-site-page";
import { Refusal } from "@/lib/refusal";
import { familyStreamUrl } from "@/lib/tribute-page";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { parlourKind } from "./shared";

export type TributesDal = {
  /**
   * The deceased's name as recorded, for a first draft of the tribute
   * (src/lib/assistant/write-tribute.ts). Nothing else on the case is
   * read for it.
   */
  nameFor(caseId: string): Promise<string>;
  save(caseId: string, body: string): Promise<TributeDraft>;
  approve(id: string): Promise<TributeDraft>;
  latest(caseId: string): Promise<TributeDraft | null>;
  /** The wording a person approved most recently: what a programme prints. */
  approved(caseId: string): Promise<TributeDraft | null>;
  /**
   * Publishes the latest approved wording as a page the family can open.
   * An open page for the case is returned again. A draft is refused.
   */
  publish(caseId: string): Promise<TributePage>;
  withdraw(id: string): Promise<TributePage>;
  current(caseId: string): Promise<TributePage | null>;
  /**
   * Attaches or clears a stream link on the open family page. An empty
   * value clears it. The page shows the link. The video stays on YouTube,
   * Facebook, or Vimeo.
   */
  setStream(caseId: string, url: string): Promise<TributePage>;
  /**
   * Lists the case's open family page as a funeral notice on the parlour's
   * website, because somebody in the family asked: `askedBy` is who, as
   * they gave their name. Shown for SITE_NOTICE_DAYS. Listing again starts
   * the days again and records who asked this time.
   */
  listOnSite(caseId: string, askedBy: string): Promise<TributePage>;
  /** Takes the notice off the website at once. The family page itself stays. */
  takeOffSite(caseId: string): Promise<TributePage>;
};

export function makeTributesDal(tx: TenantClient, actor: Actor, context: AccessContext): TributesDal {
  return {
    async nameFor(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Deceased", caseId);
      const deceased = await tx.deceased.findUnique({ where: { caseId }, select: { id: true, fullName: true } });
      if (!deceased) throw new Refusal("Case not found in this parlour.");
      await record(tx, actor, context, "READ", "Deceased", deceased.id, { caseId });
      return deceased.fullName;
    },
    async save(caseId, body) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TributeDraft", caseId);
      const text = body.trim();
      if (!text) throw new Refusal("A tribute needs words before it can be saved.");
      const existing = await tx.case.findUnique({ where: { id: caseId }, select: { id: true } });
      if (!existing) throw new Refusal("Case not found in this parlour.");
      const row = await tx.tributeDraft.create({
        data: { tenantId: actor.tenantId, caseId, body: text },
      });
      await record(tx, actor, context, "CREATE", "TributeDraft", row.id, { caseId });
      return row;
    },
    async approve(id) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TributeDraft", id);
      const draft = await tx.tributeDraft.findUnique({ where: { id } });
      if (!draft) throw new Refusal("That tribute is not on this case.");
      if (draft.status === "APPROVED") return draft;
      const row = await tx.tributeDraft.update({
        where: { id },
        data: {
          status: "APPROVED",
          approvedAt: new Date(),
          approvedByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "UPDATE", "TributeDraft", id, { status: "APPROVED" });
      return row;
    },
    async latest(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TributeDraft", caseId);
      return tx.tributeDraft.findFirst({
        where: { caseId },
        orderBy: { createdAt: "desc" },
      });
    },
    async approved(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TributeDraft", caseId);
      // The same choice the programme is issued with (documents.issue).
      return tx.tributeDraft.findFirst({
        where: { caseId, status: "APPROVED" },
        orderBy: { approvedAt: "desc" },
      });
    },
    async publish(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TributePage", caseId);
      // A family page is public, under the parlour's name, for anyone with
      // the link. In a trial the family is made up and the name is a real
      // prospect's. The database refuses the page too (TributePage_not_in_a_trial).
      if ((await parlourKind(tx, actor.tenantId)).kind === "TRIAL") {
        throw new Refusal("A trial parlour publishes no public page. Its people are made up.");
      }
      const draft = await tx.tributeDraft.findFirst({
        where: { caseId, status: "APPROVED" },
        orderBy: { createdAt: "desc" },
      });
      if (!draft) {
        throw new Refusal("Approve the wording before publishing a page for the family.");
      }
      const open = await tx.tributePage.findFirst({
        where: { caseId, revokedAt: null },
        orderBy: { publishedAt: "desc" },
      });
      if (open) return open;
      const kase = await tx.case.findUnique({
        where: { id: caseId },
        include: { deceased: true, tenant: true },
      });
      if (!kase) throw new Refusal("Case not found in this parlour.");
      const branding = await tx.tenantBranding.findUnique({
        where: { tenantId: actor.tenantId },
      });
      const snapshot = {
        version: 1 as const,
        deceasedName: kase.deceased?.fullName ?? null,
        body: draft.body,
        parlourName: branding?.legalName ?? kase.tenant.name,
      };
      const row = await tx.tributePage.create({
        data: {
          tenantId: actor.tenantId,
          caseId,
          tributeDraftId: draft.id,
          token: randomBytes(32).toString("base64url"),
          snapshot,
          publishedByUserId: actor.userId,
        },
      });
      await record(tx, actor, context, "CREATE", "TributePage", row.id, { caseId });
      return row;
    },
    async withdraw(id) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TributePage", id);
      const page = await tx.tributePage.findUnique({ where: { id } });
      if (!page) throw new Refusal("That page is not in this parlour.");
      if (page.revokedAt) return page;
      const row = await tx.tributePage.update({
        where: { id },
        data: { revokedAt: new Date() },
      });
      await record(tx, actor, context, "UPDATE", "TributePage", id, { revoked: true });
      return row;
    },
    async current(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TributePage", caseId);
      return tx.tributePage.findFirst({
        where: { caseId },
        orderBy: { publishedAt: "desc" },
      });
    },
    async setStream(caseId, url) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TributePage", caseId);
      const page = await tx.tributePage.findFirst({
        where: { caseId, revokedAt: null },
        orderBy: { publishedAt: "desc" },
      });
      if (!page) {
        throw new Refusal("Publish a page for the family before adding a stream link.");
      }
      const trimmed = url.trim();
      const streamUrl = trimmed ? familyStreamUrl(trimmed) : null;
      if (trimmed && !streamUrl) {
        throw new Refusal("The stream link must be an https YouTube, Facebook, or Vimeo address.");
      }
      const row = await tx.tributePage.update({
        where: { id: page.id },
        data: { streamUrl },
      });
      await record(tx, actor, context, "UPDATE", "TributePage", page.id, {
        stream: streamUrl ? "set" : "cleared",
      });
      return row;
    },
    async listOnSite(caseId, askedBy) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TributePage", caseId);
      const problem = askedByProblem(askedBy);
      if (problem) throw new Refusal(problem);
      const page = await tx.tributePage.findFirst({
        where: { caseId, revokedAt: null },
        orderBy: { publishedAt: "desc" },
      });
      if (!page) throw new Refusal("Publish a page for the family before listing it on the website.");
      const name = (page.snapshot as { deceasedName?: unknown } | null)?.deceasedName;
      if (typeof name !== "string" || !name.trim()) {
        throw new Refusal("This family page has no name on it, so a notice would have nothing to show.");
      }
      const row = await tx.tributePage.update({
        where: { id: page.id },
        data: {
          siteListedAt: new Date(),
          siteListedByUserId: actor.userId,
          siteAskedBy: askedBy.trim(),
          siteUnlistedAt: null,
        },
      });
      // Who asked is in the row, read only on the case file; the trail
      // says that it happened.
      await record(tx, actor, context, "UPDATE", "TributePage", page.id, { site: "listed" });
      return row;
    },
    async takeOffSite(caseId) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TributePage", caseId);
      const page = await tx.tributePage.findFirst({
        where: { caseId, siteListedAt: { not: null } },
        orderBy: { siteListedAt: "desc" },
      });
      if (!page) throw new Refusal("This family page is not on the website.");
      if (page.siteUnlistedAt) return page;
      const row = await tx.tributePage.update({
        where: { id: page.id },
        data: { siteUnlistedAt: new Date() },
      });
      await record(tx, actor, context, "UPDATE", "TributePage", page.id, { site: "taken off" });
      return row;
    },
  };
}
