import type { PaymentProvider, TenantKind } from "@/generated/prisma/client";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { PLAN_SETTINGS_ROLES } from "./shared";

/**
 * Whether members may pay their premium from the app: the owner's switch,
 * off by default (owner's decision, 17 November 2026; migration
 * 20261117120000). Some parlours keep payment at the desk, and some
 * underwriters will not allow it, so it is an option and never the default.
 *
 * It can be switched on only while the parlour's own merchant account with
 * a licensed provider is connected, and off at any time. Who changed it,
 * and when, is on the row and in the audit trail. Only the owner sees it or
 * changes it: it decides where members' money is sent.
 *
 * Connecting a real provider's account is not here yet, because no
 * provider is chosen (docs/PLAN.md §8). In a DEMO or TRIAL parlour the
 * owner can connect the demonstration provider, which moves no money; the
 * database refuses it for a LIVE parlour whatever this file says.
 */
export type PaymentSettingsView = {
  tenantKind: TenantKind;
  provider: PaymentProvider | null;
  merchantAccount: string | null;
  connectedAt: Date | null;
  memberPaymentsOn: boolean;
  changedAt: Date | null;
  changedBy: string | null;
};

export type PaymentSettingsDal = {
  get(): Promise<PaymentSettingsView>;
  /** The demonstration provider, in a parlour that is not live. Leaves the switch as it was. */
  connectDemonstration(): Promise<void>;
  setMemberPayments(on: boolean): Promise<void>;
};

/** The demonstration merchant account is named after the parlour, so a screen shows whose it stands in for. */
export function demonstrationAccountFor(slug: string): string {
  return `demo-${slug}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
}

export function makePaymentSettingsDal(tx: TenantClient, actor: Actor, context: AccessContext): PaymentSettingsDal {
  return {
    async get() {
      await assertRole(actor, context, PLAN_SETTINGS_ROLES, "PaymentSettings");
      const tenant = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { kind: true } });
      const row = await tx.paymentSettings.findUnique({
        where: { tenantId: actor.tenantId },
        include: { changedBy: { select: { name: true } } },
      });
      await record(tx, actor, context, "READ", "PaymentSettings", row?.id ?? null, {
        on: row?.memberPaymentsOn ?? false,
      });
      return {
        tenantKind: tenant?.kind ?? "LIVE",
        provider: row?.provider ?? null,
        merchantAccount: row?.merchantAccount ?? null,
        connectedAt: row?.connectedAt ?? null,
        memberPaymentsOn: row?.memberPaymentsOn ?? false,
        changedAt: row ? row.changedAt : null,
        changedBy: row?.changedBy.name ?? null,
      };
    },
    async connectDemonstration() {
      await assertRole(actor, context, PLAN_SETTINGS_ROLES, "PaymentSettings");
      const tenant = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { kind: true, slug: true } });
      if (!tenant || tenant.kind === "LIVE") {
        throw new Refusal("The demonstration payment page moves no money, so a live parlour cannot use it. Connect your own merchant account with a licensed provider.");
      }
      const data = {
        provider: "DEMONSTRATION" as const,
        merchantAccount: demonstrationAccountFor(tenant.slug),
        connectedAt: new Date(),
        connectedByUserId: actor.userId,
        changedByUserId: actor.userId,
      };
      const row = await tx.paymentSettings.upsert({
        where: { tenantId: actor.tenantId },
        create: { tenantId: actor.tenantId, ...data },
        update: data,
        select: { id: true },
      });
      await record(tx, actor, context, "UPDATE", "PaymentSettings", row.id, { connected: "DEMONSTRATION" });
    },
    async setMemberPayments(on) {
      await assertRole(actor, context, PLAN_SETTINGS_ROLES, "PaymentSettings");
      const row = await tx.paymentSettings.findUnique({
        where: { tenantId: actor.tenantId },
        select: { id: true, merchantAccount: true },
      });
      if (on && !row?.merchantAccount) {
        throw new Refusal("Connect the parlour's own merchant account first. Members' money goes there, never through us.");
      }
      if (!row) return;
      await tx.paymentSettings.update({
        where: { id: row.id },
        data: { memberPaymentsOn: on, changedByUserId: actor.userId },
      });
      await record(tx, actor, context, "UPDATE", "PaymentSettings", row.id, { memberPaymentsOn: on });
    },
  };
}
