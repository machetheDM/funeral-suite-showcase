import type { TenantBranding } from "@/generated/prisma/client";
import { DEFAULT_MEMBER_TERM, isMemberTerm, type MemberTermName } from "@/lib/member-term";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { parlourKind } from "./shared";

export type TenantBrandingDal = {
  /** Letterhead used when a quotation prints. Null until staff save it. */
  get(): Promise<TenantBranding | null>;
  /**
   * Creates or replaces the parlour letterhead. Without this, a quote
   * prints with no address the family would recognise as theirs.
   */
  upsert(input: TenantBrandingInput): Promise<TenantBranding>;
  /** The parlour's word for the main member, for a heading. Not audited: see the method. */
  memberTerm(): Promise<MemberTermName>;
};

export type TenantBrandingInput = {
  legalName: string;
  address: string;
  phone: string;
  email?: string | null;
  registrationNo?: string | null;
  tagline?: string | null;
  waitingPeriodDays?: number | null;
  /** What the parlour calls the main member. Left out, it is not changed. */
  memberTerm?: MemberTermName;
};

export function makeTenantBrandingDal(tx: TenantClient, actor: Actor, context: AccessContext): TenantBrandingDal {
  return {
    async get() {
      // The letterhead on every paper, read wherever a paper is drawn.
      // Changing it is Letterhead and website.
      await assertRole(actor, context, CASE_FILE_ROLES, "TenantBranding", null, null);
      const row = await tx.tenantBranding.findUnique({
        where: { tenantId: actor.tenantId },
      });
      await record(tx, actor, context, "READ", "TenantBranding", row?.id ?? null, {
        found: row !== null,
      });
      return row;
    },
    async upsert(input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "TenantBranding");
      const typedName = input.legalName.trim();
      const address = input.address.trim();
      const phone = input.phone.trim();
      if (!typedName || !address || !phone) {
        throw new Refusal("Letterhead needs a name, address, and phone.");
      }
      // Every paper prints this name. In a trial it ends "(TRIAL)", so no
      // certificate or statement printed there passes for a real one; the
      // database refuses one that does not (TenantBranding_trial_says_so),
      // and the data layer adds it rather than stop the owner for it.
      const trial = (await parlourKind(tx, actor.tenantId)).kind === "TRIAL";
      const legalName = trial && !typedName.endsWith(" (TRIAL)") ? `${typedName} (TRIAL)` : typedName;
      if (input.memberTerm !== undefined && !isMemberTerm(input.memberTerm)) {
        throw new Refusal("Choose what the main person on a policy is called from the list.");
      }
      const data = {
        legalName,
        address,
        phone,
        email: input.email?.trim() || null,
        registrationNo: input.registrationNo?.trim() || null,
        tagline: input.tagline?.trim() || null,
        ...(input.waitingPeriodDays !== undefined
          ? { waitingPeriodDays: input.waitingPeriodDays }
          : {}),
        ...(input.memberTerm !== undefined ? { memberTerm: input.memberTerm } : {}),
        updatedAt: new Date(),
      };
      const existing = await tx.tenantBranding.findUnique({
        where: { tenantId: actor.tenantId },
      });
      const row = existing
        ? await tx.tenantBranding.update({
            where: { id: existing.id },
            data,
          })
        : await tx.tenantBranding.create({
            data: { tenantId: actor.tenantId, ...data },
          });
      await record(
        tx,
        actor,
        context,
        existing ? "UPDATE" : "CREATE",
        "TenantBranding",
        row.id,
        input.memberTerm !== undefined ? { memberTerm: input.memberTerm } : undefined,
      );
      return row;
    },
    // One word for a heading, read on the book's pages every visit. Not
    // audited, for the reason the parlour's name in the app header is not
    // (app-shell.tsx): it is the parlour's own label, not a family's
    // record, and a row for it on every page view would bury the reads
    // that matter. Row-level security still keeps it to this parlour.
    async memberTerm() {
      const row = await tx.tenantBranding.findUnique({
        where: { tenantId: actor.tenantId },
        select: { memberTerm: true },
      });
      return row?.memberTerm ?? DEFAULT_MEMBER_TERM;
    },
  };
}
