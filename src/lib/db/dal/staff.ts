import type { Staff } from "@/generated/prisma/client";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { rethrowRosterName } from "./shared";

export type StaffDal = {
  /** Roster, name order. Drivers are refused; a note is not a named person. */
  list(): Promise<Staff[]>;
  create(input: StaffInput): Promise<Staff>;
};

export type StaffInput = {
  name: string;
  notes?: string;
};

export function makeStaffDal(tx: TenantClient, actor: Actor, context: AccessContext): StaffDal {
  return {
    async list() {
      // Names to book on a service day, read on the case file and the
      // schedule. Adding a name is Stock and fleet.
      await assertRole(actor, context, CASE_FILE_ROLES, "Staff", null, null);
      const rows = await tx.staff.findMany({ orderBy: { name: "asc" } });
      await record(tx, actor, context, "READ", "Staff", null, { count: rows.length });
      return rows;
    },
    async create(input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Staff");
      const name = input.name.trim();
      if (!name) throw new Refusal("A person needs a name, as recorded.");
      const taken = await tx.staff.findFirst({
        where: { name: { equals: name, mode: "insensitive" } },
        select: { id: true },
      });
      if (taken) throw new Refusal("A person with that name is already on the roster.");
      try {
        const row = await tx.staff.create({
          data: {
            tenantId: actor.tenantId,
            name,
            notes: input.notes?.trim() || null,
          },
        });
        await record(tx, actor, context, "CREATE", "Staff", row.id);
        return row;
      } catch (error) {
        rethrowRosterName(error, "A person with that name is already on the roster.");
      }
    },
  };
}
