import type { Vehicle } from "@/generated/prisma/client";
import { Refusal } from "@/lib/refusal";
import { isVehicleKind, type VehicleKindName } from "@/lib/vehicle-kinds";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { rethrowRosterName } from "./shared";

export type VehiclesDal = {
  /** Fleet, kind then name. */
  list(): Promise<Vehicle[]>;
  create(input: VehicleInput): Promise<Vehicle>;
};

export type VehicleInput = {
  name: string;
  kind: VehicleKindName;
  notes?: string;
};

export function makeVehiclesDal(tx: TenantClient, actor: Actor, context: AccessContext): VehiclesDal {
  return {
    async list() {
      // As the staff list: read to book a hearse; added under Stock and fleet.
      await assertRole(actor, context, CASE_FILE_ROLES, "Vehicle", null, null);
      const rows = await tx.vehicle.findMany({
        orderBy: [{ kind: "asc" }, { name: "asc" }],
      });
      await record(tx, actor, context, "READ", "Vehicle", null, { count: rows.length });
      return rows;
    },
    async create(input) {
      await assertRole(actor, context, CASE_FILE_ROLES, "Vehicle");
      const kind = input.kind.trim();
      if (!isVehicleKind(kind)) throw new Refusal("Choose a vehicle kind.");
      const name = input.name.trim();
      if (!name) throw new Refusal("A vehicle needs a name, as recorded.");
      const taken = await tx.vehicle.findFirst({
        where: { name: { equals: name, mode: "insensitive" } },
        select: { id: true },
      });
      if (taken) throw new Refusal("A vehicle with that name is already in the fleet.");
      try {
        const row = await tx.vehicle.create({
          data: {
            tenantId: actor.tenantId,
            name,
            kind,
            notes: input.notes?.trim() || null,
          },
        });
        await record(tx, actor, context, "CREATE", "Vehicle", row.id, { kind });
        return row;
      } catch (error) {
        rethrowRosterName(error, "A vehicle with that name is already in the fleet.");
      }
    },
  };
}
