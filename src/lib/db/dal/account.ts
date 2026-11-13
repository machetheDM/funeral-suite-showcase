import { Prisma, type UserRole } from "@/generated/prisma/client";
import { hashPassword, passwordProblem, verifyPassword } from "@/lib/auth/password";
import { parlourMonthBounds, type MoneyRow } from "@/lib/money-export";
import {
  EXPORTED_COLUMNS,
  EXPORTED_TABLES,
  EXPORT_README,
  LEFT_OUT_COLUMNS,
  NOT_EXPORTED_TABLES,
  type ParlourExport,
} from "@/lib/parlour-export";
import { parlourDayOf } from "@/lib/parlour-time";
import { Refusal } from "@/lib/refusal";
import { EXAMPLE_SIGN_IN_REFUSAL } from "@/lib/trial/marks";
import type { Actor } from "../actor";
import { COLLECTION_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";

export type AccountDal = {
  /** Current password required. Revokes every session for this person. */
  changePassword(currentPassword: string, nextPassword: string): Promise<void>;
  /**
   * Owner only. People in this parlour, not the owner themselves. In a
   * trial that includes the made-up office sign-in (`exampleOnly`), which
   * is given no password and never switched on.
   */
  listColleagues(): Promise<
    Array<{
      id: string;
      name: string;
      email: string;
      role: UserRole;
      disabledAt: Date | null;
      exampleOnly: boolean;
      parlourRole: { id: string; name: string } | null;
    }>
  >;
  /**
   * Owner adds a person who can sign in. Either a role the owner made
   * (`roleId`: they sign in at its level and open what it ticks) or a
   * plain level: staff, admin, or driver. A second owner is refused. The
   * password is told in the room.
   */
  addColleague(input: {
    name: string;
    email: string;
    role: "ADMIN" | "STAFF" | "DRIVER";
    roleId?: string | null;
    password: string;
  }): Promise<{ id: string }>;
  /**
   * Owner gives a person one of the parlour's roles, or takes it away
   * (`roleId` null: they keep their level and open all it allows). Takes
   * effect on their next page; nobody is signed out.
   */
  setColleagueRole(userId: string, roleId: string | null): Promise<void>;
  /** Owner ends or restores a colleague sign-in. Ending it revokes their sessions. */
  setColleagueAccess(userId: string, enabled: boolean): Promise<void>;
  /**
   * Owner sets a password for someone else in this parlour and revokes
   * their sessions. There is no email. The owner tells them in the room.
   */
  setColleaguePassword(userId: string, nextPassword: string): Promise<void>;
  /**
   * This parlour's book, cases, and stock. Password hashes and session
   * tokens are not selected. Another parlour's rows are not visible.
   */
  exportRecords(): Promise<ParlourExport>;
  /**
   * One parlour month's money events, for the bookkeeper: case payments
   * and premiums by when they were recorded, payouts by the day the
   * provider paid. References, not names. The owner's, as the records are.
   */
  moneyForMonth(period: string): Promise<{ slug: string; rows: MoneyRow[] }>;
};

export function makeAccountDal(tx: TenantClient, actor: Actor, context: AccessContext): AccountDal {
  return {
    async changePassword(currentPassword, nextPassword) {
      await assertRole(actor, context, COLLECTION_ROLES, "User", actor.userId);
      const user = await tx.user.findUnique({ where: { id: actor.userId } });
      if (!user?.passwordHash) throw new Refusal("That is not the current password.");
      const ok = await verifyPassword(user.passwordHash, currentPassword);
      if (!ok) throw new Refusal("That is not the current password.");
      const problem = passwordProblem(nextPassword);
      if (problem) throw new Refusal(problem);
      if (await verifyPassword(user.passwordHash, nextPassword)) {
        throw new Refusal("Choose a different password.");
      }
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash: await hashPassword(nextPassword) },
      });
      await tx.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await record(tx, actor, context, "UPDATE", "User", user.id, { password: "changed" });
    },
    async listColleagues() {
      await assertRole(actor, context, ["OWNER"], "User");
      return tx.user.findMany({
        where: { id: { not: actor.userId } },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          disabledAt: true,
          exampleOnly: true,
          parlourRole: { select: { id: true, name: true } },
        },
        orderBy: { name: "asc" },
      });
    },
    async setColleaguePassword(userId, nextPassword) {
      await assertRole(actor, context, ["OWNER"], "User", userId);
      if (userId === actor.userId) {
        throw new Refusal("Change your own password with the current one.");
      }
      const problem = passwordProblem(nextPassword);
      if (problem) throw new Refusal(problem);
      const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, exampleOnly: true } });
      if (!user) throw new Refusal("That person is not in this parlour.");
      // The database's CHECK (User_example_cannot_sign_in) refuses it too;
      // this says why in words the owner can read.
      if (user.exampleOnly) throw new Refusal(EXAMPLE_SIGN_IN_REFUSAL);
      await tx.user.update({
        where: { id: userId },
        data: { passwordHash: await hashPassword(nextPassword) },
      });
      await tx.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await record(tx, actor, context, "UPDATE", "User", userId, { password: "set" });
    },
    async addColleague(input) {
      await assertRole(actor, context, ["OWNER"], "User");
      const name = input.name.trim();
      const email = input.email.trim().toLowerCase();
      if (!name) throw new Refusal("Record the name as they gave it.");
      if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Refusal("That email cannot be used to sign in.");
      let level: UserRole = input.role;
      let parlourRoleId: string | null = null;
      if (input.roleId) {
        // RLS keeps the lookup to this parlour, and the composite key
        // would refuse another parlour's role anyway.
        const chosen = await tx.parlourRole.findUnique({ where: { id: input.roleId }, select: { id: true, level: true } });
        if (!chosen) throw new Refusal("That role is not one of this parlour's.");
        level = chosen.level;
        parlourRoleId = chosen.id;
      } else if (input.role !== "ADMIN" && input.role !== "STAFF" && input.role !== "DRIVER") {
        throw new Refusal("Choose staff, admin, or driver.");
      }
      const problem = passwordProblem(input.password);
      if (problem) throw new Refusal(problem);
      try {
        const row = await tx.user.create({
          data: {
            tenantId: actor.tenantId,
            name,
            email,
            role: level,
            parlourRoleId,
            passwordHash: await hashPassword(input.password),
          },
          select: { id: true },
        });
        await record(tx, actor, context, "CREATE", "User", row.id, { role: level, parlourRoleId });
        return row;
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          throw new Refusal("That email is already in use.");
        }
        throw error;
      }
    },
    async setColleagueRole(userId, roleId) {
      await assertRole(actor, context, ["OWNER"], "User", userId);
      if (userId === actor.userId) throw new Refusal("The owner opens everything, and is not given a role.");
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, role: true, exampleOnly: true, parlourRoleId: true },
      });
      if (!user) throw new Refusal("That person is not in this parlour.");
      if (user.role === "OWNER") throw new Refusal("The owner opens everything, and is not given a role.");
      if (user.exampleOnly) throw new Refusal(EXAMPLE_SIGN_IN_REFUSAL);
      if (roleId === null) {
        await tx.user.update({ where: { id: userId }, data: { parlourRoleId: null } });
        await record(tx, actor, context, "UPDATE", "User", userId, { parlourRoleId: null, was: user.parlourRoleId });
        return;
      }
      const chosen = await tx.parlourRole.findUnique({ where: { id: roleId }, select: { id: true, level: true } });
      if (!chosen) throw new Refusal("That role is not one of this parlour's.");
      await tx.user.update({ where: { id: userId }, data: { role: chosen.level, parlourRoleId: chosen.id } });
      await record(tx, actor, context, "UPDATE", "User", userId, {
        parlourRoleId: chosen.id,
        was: user.parlourRoleId,
        role: chosen.level,
      });
    },
    async setColleagueAccess(userId, enabled) {
      await assertRole(actor, context, ["OWNER"], "User", userId);
      if (userId === actor.userId) throw new Refusal("You cannot end your own sign-in here.");
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, role: true, exampleOnly: true },
      });
      if (!user) throw new Refusal("That person is not in this parlour.");
      if (user.role === "OWNER") throw new Refusal("The owner sign-in stays with the current password.");
      // Switched off for good, and ending it again would only add a row
      // to the trail saying the owner did something they cannot.
      if (user.exampleOnly) throw new Refusal(EXAMPLE_SIGN_IN_REFUSAL);
      await tx.user.update({
        where: { id: userId },
        data: { disabledAt: enabled ? null : new Date() },
      });
      if (!enabled) {
        await tx.session.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      await record(tx, actor, context, "UPDATE", "User", userId, { access: enabled ? "enabled" : "disabled" });
    },
    async moneyForMonth(period) {
      await assertRole(actor, context, ["OWNER"], "Tenant");
      const bounds = parlourMonthBounds(period);
      if (!bounds) throw new Refusal("Choose the month to download.");
      const parlour = await tx.tenant.findUnique({ where: { id: actor.tenantId }, select: { slug: true } });
      if (!parlour) throw new Refusal("This parlour is not on file.");
      const within = { gte: bounds.start, lt: bounds.end };
      const payments = await tx.payment.findMany({
        where: { receivedAt: within },
        select: {
          kind: true,
          amountCents: true,
          method: true,
          receivedAt: true,
          externalRef: true,
          case: { select: { reference: true } },
          recordedBy: { select: { name: true } },
        },
      });
      const premiums = await tx.premiumEvent.findMany({
        where: { createdAt: within },
        select: {
          kind: true,
          amountCents: true,
          period: true,
          method: true,
          createdAt: true,
          member: { select: { membershipNo: true } },
          recordedBy: { select: { name: true } },
        },
      });
      // paidOn is a calendar day, so the month is compared as days.
      const firstDay = new Date(`${period}-01T00:00:00Z`);
      const nextFirstDay = new Date(`${parlourDayOf(bounds.end)}T00:00:00Z`);
      const payouts = await tx.claimPayout.findMany({
        where: { paidOn: { gte: firstDay, lt: nextFirstDay } },
        select: {
          amountCents: true,
          paidOn: true,
          providerReference: true,
          claim: { select: { member: { select: { membershipNo: true } } } },
          recordedBy: { select: { name: true } },
        },
      });
      const rows: MoneyRow[] = [
        ...payments.map((payment) => ({
          at: payment.receivedAt,
          kind: payment.kind === "REFUNDED" ? ("CASE_PAYMENT_REFUNDED" as const) : ("CASE_PAYMENT_RECEIVED" as const),
          reference: payment.case.reference,
          method: payment.method,
          amountCents: payment.amountCents,
          externalRef: payment.externalRef,
          recordedBy: payment.recordedBy?.name ?? null,
        })),
        ...premiums.map((premium) => ({
          at: premium.createdAt,
          kind: premium.kind === "REFUNDED" ? ("PREMIUM_REFUNDED" as const) : ("PREMIUM_RECEIVED" as const),
          reference: premium.member.membershipNo,
          forMonth: premium.period,
          method: premium.method,
          amountCents: premium.amountCents,
          externalRef: null,
          recordedBy: premium.recordedBy?.name ?? null,
        })),
        ...payouts.map((payout) => ({
          at: payout.paidOn,
          dayOnly: true,
          kind: "CLAIM_PAYOUT" as const,
          reference: payout.claim.member.membershipNo,
          method: null,
          amountCents: payout.amountCents,
          externalRef: payout.providerReference,
          recordedBy: payout.recordedBy.name,
        })),
      ];
      await record(tx, actor, context, "READ", "Tenant", actor.tenantId, { moneyForMonth: period, rows: rows.length });
      return { slug: parlour.slug, rows };
    },
    async exportRecords() {
      await assertRole(actor, context, ["OWNER"], "Tenant");
      const parlour = await tx.tenant.findUnique({
        where: { id: actor.tenantId },
        select: { name: true, slug: true },
      });
      if (!parlour) throw new Refusal("This parlour is not on file.");
      // Postgres writes each row as JSON itself, so a day stays a day and
      // an amount stays a number. A time without a zone is UTC by this
      // codebase's convention, and is written so, with the Z.
      const types = await tx.$queryRaw<{ table_name: string; column_name: string; data_type: string }[]>`
          SELECT table_name, column_name, data_type FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = ANY(${EXPORTED_TABLES})`;
      const typeOf = new Map(types.map((row) => [`${row.table_name}.${row.column_name}`, row.data_type]));
      // The names are this file's own constants, never a request's, and
      // quoted all the same. Row-level security keeps the rows to this
      // parlour's, as on every other read.
      const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
      const tables = {} as ParlourExport["tables"];
      let rows = 0;
      for (const table of EXPORTED_TABLES) {
        const columns = EXPORTED_COLUMNS[table].map((column) =>
          typeOf.get(`${table}.${column}`) === "timestamp without time zone"
            ? `to_char(${quoted(column)}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${quoted(column)}`
            : quoted(column),
        );
        const [{ list }] = await tx.$queryRawUnsafe<{ list: Record<string, unknown>[] }[]>(
          `SELECT coalesce(json_agg(t ORDER BY t."id"), '[]'::json) AS list FROM (SELECT ${columns.join(", ")} FROM ${quoted(table)}) t`,
        );
        tables[table] = list;
        rows += list.length;
      }
      await record(tx, actor, context, "READ", "Tenant", actor.tenantId, {
        export: "records",
        tables: EXPORTED_TABLES.length,
        rows,
      });
      return {
        version: 2,
        exportedAt: new Date().toISOString(),
        parlour,
        readme: EXPORT_README,
        tables,
        notExported: { tables: { ...NOT_EXPORTED_TABLES }, columns: { ...LEFT_OUT_COLUMNS } },
      };
    },
  };
}
