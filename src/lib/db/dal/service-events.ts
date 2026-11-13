import { parlourDayBounds } from "@/lib/parlour-time";
import { Refusal } from "@/lib/refusal";
import type { Actor } from "../actor";
import { CASE_FILE_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";
import { serviceAssignmentInclude } from "./shared";
import type { ScheduledService } from "./types";

export type ServiceEventsDal = {
  /**
   * Every service that starts on the given Johannesburg calendar day,
   * written "2026-09-26", including the named person and vehicle. Used to
   * show Saturday pile-ups before they become two funerals at one venue,
   * or two funerals with one hearse. A UTC day would file a 00:00–02:00
   * service under the day before, off the list where its clash would show.
   */
  forDay(day: string): Promise<DayServiceEvent[]>;
};

/** A service on the day list, with enough case context for clash review. */
export type DayServiceEvent = ScheduledService & {
  case: {
    id: string;
    reference: string;
    deceased: { fullName: string } | null;
  };
};

export function makeServiceEventsDal(tx: TenantClient, actor: Actor, context: AccessContext): ServiceEventsDal {
  return {
    async forDay(day) {
      await assertRole(actor, context, CASE_FILE_ROLES, "ServiceEvent");
      const bounds = parlourDayBounds(day);
      if (!bounds) {
        throw new Refusal("A day is written as YYYY-MM-DD.");
      }
      const { start, end } = bounds;
      const rows = await tx.serviceEvent.findMany({
        where: {
          startsAt: { gte: start, lt: end },
        },
        orderBy: { startsAt: "asc" },
        include: {
          ...serviceAssignmentInclude,
          case: {
            select: {
              id: true,
              reference: true,
              deceased: { select: { fullName: true } },
            },
          },
        },
      });
      await record(tx, actor, context, "READ", "ServiceEvent", null, {
        day: start.toISOString().slice(0, 10),
        count: rows.length,
      });
      return rows;
    },
  };
}
