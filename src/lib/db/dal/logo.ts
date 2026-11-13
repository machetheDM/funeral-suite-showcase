import type { ParlourLogo } from "@/lib/parlour-logo";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PLAN_SETTINGS_ROLES } from "./shared";

/**
 * The parlour's logo: the mark in the office header, on the member app's
 * sign-in and on its website. The picture arrives already drawn again as a
 * PNG by src/lib/parlour-logo.ts, so what is stored is pixels the app made.
 * Only the owner changes it, as only the owner changes the website: it is
 * the parlour's mark in public. Any parlour may have one, a trial included;
 * before 11 November 2026 only the demo could (on Demo setup).
 */
export type LogoDal = {
  /** The current logo's hash and when it was set, or null. Not audited: the parlour's own mark, read as the header reads it. */
  current(): Promise<{ sha256: string; updatedAt: Date } | null>;
  set(logo: ParlourLogo): Promise<void>;
  /** Takes the logo away; the parlour's initial in a ring stands in again. False when there was none. */
  remove(): Promise<boolean>;
};

export function makeLogoDal(tx: TenantClient, actor: Actor, context: AccessContext): LogoDal {
  return {
    async current() {
      await assertRole(actor, context, CASE_FILE_ROLES, "TenantLogo");
      return tx.tenantLogo.findUnique({
        where: { tenantId: actor.tenantId },
        select: { sha256: true, updatedAt: true },
      });
    },
    async set(logo) {
      await assertRole(actor, context, PLAN_SETTINGS_ROLES, "TenantLogo");
      const existing = await tx.tenantLogo.findUnique({ where: { tenantId: actor.tenantId }, select: { id: true } });
      const data = {
        contentType: logo.contentType,
        data: new Uint8Array(logo.data),
        sha256: logo.sha256,
        updatedAt: new Date(),
      };
      const row = existing
        ? await tx.tenantLogo.update({ where: { id: existing.id }, data })
        : await tx.tenantLogo.create({ data: { tenantId: actor.tenantId, ...data } });
      // The hash names the picture without holding it.
      await record(tx, actor, context, existing ? "UPDATE" : "CREATE", "TenantLogo", row.id, {
        sha256: logo.sha256,
        bytes: logo.data.length,
      });
    },
    async remove() {
      await assertRole(actor, context, PLAN_SETTINGS_ROLES, "TenantLogo");
      const existing = await tx.tenantLogo.findUnique({ where: { tenantId: actor.tenantId }, select: { id: true } });
      if (!existing) return false;
      await tx.tenantLogo.delete({ where: { id: existing.id } });
      await record(tx, actor, context, "DELETE", "TenantLogo", existing.id);
      return true;
    },
  };
}
