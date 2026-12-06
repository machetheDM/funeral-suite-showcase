import type { ParlourHelpPage } from "@/generated/prisma/client";
import { cleanHelpPage, helpPageProblem, HELP_PAGES_MAX, type HelpPageInput } from "@/lib/parlour-help";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PLAN_SETTINGS_ROLES } from "./shared";

/**
 * The parlour's own pages for its members' assistant (src/lib/parlour-help.ts).
 * Staff read them; only the owner writes or removes one, as only the owner
 * writes the website: the assistant quotes them to members as the parlour's
 * own words. Removing a page is a plain delete. It is wording, not a record
 * of anything that happened, and the audit row says it went and who took it.
 */
export type HelpPagesDal = {
  list(): Promise<ParlourHelpPage[]>;
  /** A new page without an id; the page with that id changed with one. */
  save(input: HelpPageInput & { id?: string | null }): Promise<ParlourHelpPage>;
  remove(id: string): Promise<void>;
};

export const HELP_PAGE_TITLE_TAKEN =
  "There is already a page with that title. Change that one, or give this one another title.";
export const HELP_PAGES_FULL = `A parlour keeps at most ${HELP_PAGES_MAX} pages for its members. Remove one first.`;
export const HELP_PAGE_GONE = "That page is no longer there. Somebody may have removed it.";

export function makeHelpPagesDal(tx: TenantClient, actor: Actor, context: AccessContext): HelpPagesDal {
  return {
    async list() {
      await assertRole(actor, context, CASE_FILE_ROLES, "ParlourHelpPage");
      const pages = await tx.parlourHelpPage.findMany({
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      await record(tx, actor, context, "READ", "ParlourHelpPage", null, {
        pages: pages.length,
      });
      return pages;
    },
    async save(input) {
      await assertRole(actor, context, PLAN_SETTINGS_ROLES, "ParlourHelpPage", input.id ?? null);
      const problem = helpPageProblem(input);
      if (problem) throw new Refusal(problem.error);
      const page = cleanHelpPage(input);

      // Checked here so the owner reads a sentence; the unique index on the
      // lowered title is the rule, if two saves race.
      const same = await tx.parlourHelpPage.findFirst({
        where: {
          title: { equals: page.title, mode: "insensitive" },
          ...(input.id ? { NOT: { id: input.id } } : {}),
        },
        select: { id: true },
      });
      if (same) throw new Refusal(HELP_PAGE_TITLE_TAKEN);

      const data = {
        title: page.title,
        body: page.body,
        updatedAt: new Date(),
        updatedByUserId: actor.userId,
      };
      if (input.id) {
        const existing = await tx.parlourHelpPage.findUnique({
          where: { id: input.id },
          select: { id: true },
        });
        if (!existing) throw new Refusal(HELP_PAGE_GONE);
        const row = await tx.parlourHelpPage.update({
          where: { id: input.id },
          data,
        });
        await record(tx, actor, context, "UPDATE", "ParlourHelpPage", row.id);
        return row;
      }
      if ((await tx.parlourHelpPage.count()) >= HELP_PAGES_MAX) throw new Refusal(HELP_PAGES_FULL);
      const row = await tx.parlourHelpPage.create({
        data: { tenantId: actor.tenantId, ...data },
      });
      await record(tx, actor, context, "CREATE", "ParlourHelpPage", row.id);
      return row;
    },
    async remove(id) {
      await assertRole(actor, context, PLAN_SETTINGS_ROLES, "ParlourHelpPage", id);
      const { count } = await tx.parlourHelpPage.deleteMany({ where: { id } });
      if (count === 0) throw new Refusal(HELP_PAGE_GONE);
      await record(tx, actor, context, "DELETE", "ParlourHelpPage", id);
    },
  };
}
