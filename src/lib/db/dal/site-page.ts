import type { ParlourSitePage } from "@/generated/prisma/client";
import { SITE_NOTICE_DAYS, sitePageProblem, type SiteNotice, type SitePageInput } from "@/lib/parlour-site-page";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PLAN_SETTINGS_ROLES } from "./shared";

/**
 * The parlour's own website: what its front page says besides the
 * letterhead, and whether its plans are listed on a page of their own.
 * Staff read it; only the owner changes it, as only the owner adds a plan:
 * it is the parlour speaking in public. Whether the site is published at
 * all is the operator's (scripts/publish-parlour-site.ts), never a request's.
 */
export type SitePageDal = {
  /**
   * The page as saved, null until the owner saves one, the domain it
   * answers at, if any, and the funeral notices the website shows now.
   */
  get(): Promise<{ page: ParlourSitePage | null; domain: string | null; notices: SiteNotice[] }>;
  save(input: SitePageInput): Promise<ParlourSitePage>;
};

export function makeSitePageDal(tx: TenantClient, actor: Actor, context: AccessContext): SitePageDal {
  return {
    async get() {
      await assertRole(actor, context, CASE_FILE_ROLES, "ParlourSitePage");
      const page = await tx.parlourSitePage.findUnique({ where: { tenantId: actor.tenantId } });
      const site = await tx.parlourSite.findUnique({
        where: { tenantId: actor.tenantId },
        select: { domain: true, withdrawnAt: true },
      });
      const domain = site && site.withdrawnAt === null ? site.domain : null;
      // By the lookup's rule (migration 20261030090000), so the preview
      // shows the notices the website shows.
      const listed = await tx.tributePage.findMany({
        where: {
          siteListedAt: { gt: new Date(Date.now() - SITE_NOTICE_DAYS * 24 * 60 * 60 * 1000) },
          siteUnlistedAt: null,
          revokedAt: null,
        },
        orderBy: { siteListedAt: "desc" },
        select: { token: true, snapshot: true, siteListedAt: true },
      });
      const notices: SiteNotice[] = listed.flatMap((row) => {
        const name = (row.snapshot as { deceasedName?: unknown } | null)?.deceasedName;
        return typeof name === "string" && name.trim() && row.siteListedAt
          ? [{ name, listedAt: row.siteListedAt, token: row.token }]
          : [];
      });
      await record(tx, actor, context, "READ", "ParlourSitePage", page?.id ?? null, {
        found: page !== null,
        published: domain !== null,
        notices: notices.length,
      });
      return { page, domain, notices };
    },
    async save(input) {
      await assertRole(actor, context, PLAN_SETTINGS_ROLES, "ParlourSitePage");
      const problem = sitePageProblem(input);
      if (problem) throw new Refusal(problem.error);
      const data = {
        about: input.about?.trim() || null,
        services: input.services,
        hours: input.hours,
        languages: input.languages?.trim() || null,
        answersDayAndNight: input.answersDayAndNight,
        showPlans: input.showPlans,
        plansDisclosure: input.plansDisclosure?.trim() || null,
        theme: input.theme,
        updatedAt: new Date(),
        updatedByUserId: actor.userId,
      };
      const existing = await tx.parlourSitePage.findUnique({
        where: { tenantId: actor.tenantId },
        select: { id: true },
      });
      const row = existing
        ? await tx.parlourSitePage.update({ where: { id: existing.id }, data })
        : await tx.parlourSitePage.create({ data: { tenantId: actor.tenantId, ...data } });
      // What changed in kind, not the words: the words are on the page.
      await record(tx, actor, context, existing ? "UPDATE" : "CREATE", "ParlourSitePage", row.id, {
        showPlans: input.showPlans,
      });
      return row;
    },
  };
}
