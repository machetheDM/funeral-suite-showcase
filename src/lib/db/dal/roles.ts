import { Prisma, type UserRole } from "@/generated/prisma/client";
import { Refusal } from "@/lib/refusal";
import { isRoleArea, parseRoleInput, type RoleArea, type RoleInput } from "@/lib/roles";
import type { Actor } from "../actor";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";

/**
 * The roles the owner makes (src/lib/roles.ts). Owner only, all of it:
 * a role decides what other people see, so only the person who answers
 * for the parlour sets one.
 */
export type RolesDal = {
  list(): Promise<Array<{ id: string; name: string; level: UserRole; areas: RoleArea[]; people: number }>>;
  create(input: { name: unknown; level: unknown; areas: readonly unknown[] }): Promise<{ id: string }>;
  /** Changes the name, level or areas. Everybody holding it moves with it, on their next page. */
  update(roleId: string, input: { name: unknown; level: unknown; areas: readonly unknown[] }): Promise<void>;
  /** Refused while anybody holds it: the database keeps the foreign key. */
  remove(roleId: string): Promise<void>;
};

function roleOrThrow(input: { name: unknown; level: unknown; areas: readonly unknown[] }): RoleInput {
  const parsed = parseRoleInput(input);
  if ("error" in parsed) throw new Refusal(parsed.error);
  return parsed.role;
}

/** The unique index on the name, said in words. */
function sameRoleName(error: unknown): Error | null {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    return new Error("This parlour already has a role with that name.");
  }
  return null;
}

export function makeRolesDal(tx: TenantClient, actor: Actor, context: AccessContext): RolesDal {
  return {
    async list() {
      await assertRole(actor, context, ["OWNER"], "ParlourRole");
      const rows = await tx.parlourRole.findMany({
        orderBy: { name: "asc" },
        select: { id: true, name: true, level: true, areas: true, _count: { select: { people: true } } },
      });
      await record(tx, actor, context, "READ", "ParlourRole", null, { count: rows.length });
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        level: row.level,
        areas: row.areas.filter(isRoleArea),
        people: row._count.people,
      }));
    },
    async create(input) {
      await assertRole(actor, context, ["OWNER"], "ParlourRole");
      const role = roleOrThrow(input);
      try {
        const row = await tx.parlourRole.create({
          data: { tenantId: actor.tenantId, name: role.name, level: role.level, areas: role.areas },
          select: { id: true },
        });
        await record(tx, actor, context, "CREATE", "ParlourRole", row.id, {
          name: role.name,
          level: role.level,
          areas: role.areas.join(","),
        });
        return row;
      } catch (error) {
        throw sameRoleName(error) ?? error;
      }
    },
    async update(roleId, input) {
      await assertRole(actor, context, ["OWNER"], "ParlourRole", roleId);
      const role = roleOrThrow(input);
      const before = await tx.parlourRole.findUnique({ where: { id: roleId }, select: { level: true, areas: true } });
      if (!before) throw new Refusal("That role is not one of this parlour's.");
      try {
        // The database moves everybody holding it to a new level in the
        // same statement (ParlourRole_level_moves_people).
        await tx.parlourRole.update({
          where: { id: roleId },
          data: { name: role.name, level: role.level, areas: role.areas, updatedAt: new Date() },
        });
      } catch (error) {
        throw sameRoleName(error) ?? error;
      }
      await record(tx, actor, context, "UPDATE", "ParlourRole", roleId, {
        name: role.name,
        level: role.level,
        areas: role.areas.join(","),
        wasLevel: before.level,
        wasAreas: before.areas.join(","),
      });
    },
    async remove(roleId) {
      await assertRole(actor, context, ["OWNER"], "ParlourRole", roleId);
      const row = await tx.parlourRole.findUnique({
        where: { id: roleId },
        select: { name: true, _count: { select: { people: true } } },
      });
      if (!row) throw new Refusal("That role is not one of this parlour's.");
      if (row._count.people > 0) {
        throw new Refusal(`${row.name} is still given to somebody. Give them another role first.`);
      }
      await tx.parlourRole.delete({ where: { id: roleId } });
      await record(tx, actor, context, "DELETE", "ParlourRole", roleId, { name: row.name });
    },
  };
}
