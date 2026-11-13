import { redirect } from "next/navigation";
import { AREA_HOME } from "@/lib/area-pages";
import { areaOpen, ROLE_AREA_KEYS, type RoleArea } from "@/lib/roles";
import type { Actor } from "./actor";
import { AccessDeniedError, withActor } from "./dal";

/**
 * A page's own door, for a person whose role the owner made.
 *
 * Without it a closed page still refuses, in the data layer, but on its
 * first read, and the person sees "This page couldn't load" as if the app
 * were broken. With it they see a page that says the area is not part of
 * their role and links to what is. The refusal is still the data layer's,
 * so it is in the audit trail with the area it asked for.
 *
 * Called after the page's own requireActor try/catch, never inside it:
 * redirect() throws, and a catch meant for "no session" would swallow it.
 */
export async function requireArea(actor: Actor, area: RoleArea, route: string): Promise<void> {
  if (actor.role === "OWNER" || actor.areas === null || actor.areas === undefined) return;
  try {
    await withActor(actor, { purpose: `open ${route}`, route }, (dal) => dal.access.require(area));
  } catch (error) {
    if (error instanceof AccessDeniedError) {
      // The cases list is where signing in lands. A role without it goes to
      // its own first page instead of to a refusal it did nothing to earn.
      if (route === "/") {
        const first = firstOpenArea(actor.areas);
        if (first && AREA_HOME[first].href !== "/") redirect(AREA_HOME[first].href);
      }
      redirect(`/not-open?area=${area}`);
    }
    throw error;
  }
}

/**
 * The first area of the menu a role opens. Claims is never first: it has
 * no page of its own, only sections of a member's page.
 */
export function firstOpenArea(areas: readonly RoleArea[] | null | undefined): RoleArea | null {
  return ROLE_AREA_KEYS.find((area) => area !== "claims" && areaOpen(areas, area)) ?? null;
}
