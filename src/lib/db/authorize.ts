import type { UserRole } from "@/generated/prisma/client";
import type { Actor } from "./actor";

/**
 * Who may touch which family-facing records.
 *
 * Authorization lives in the DAL, not in proxy.ts — Next 16 may put proxy on a
 * CDN, and a cookie presence check cannot know that a DRIVER must not open the
 * book. Row-level security still scopes every query to one parlour; this layer
 * answers the narrower question inside that parlour.
 *
 * ARCHITECTURE §6: a driver sees collections, not the book. Without this check
 * a signed-in driver with a valid cookie would pass every Member read and the
 * audit trail would look like ordinary staff work.
 */

/** Opens cases, reads the case file, and works the book. */
export const CASE_FILE_ROLES: readonly UserRole[] = ["OWNER", "ADMIN", "STAFF"];

/** The book (members). Drivers are excluded on purpose. */
export const BOOK_ROLES: readonly UserRole[] = ["OWNER", "ADMIN", "STAFF"];

/** Collections are operational — drivers need them; staff assign them. */
export const COLLECTION_ROLES: readonly UserRole[] = [
  "OWNER",
  "ADMIN",
  "STAFF",
  "DRIVER",
];

export class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessDeniedError";
  }
}

export function roleAllowed(actor: Actor, allowed: readonly UserRole[]): boolean {
  return allowed.includes(actor.role);
}
