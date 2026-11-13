import type { RoleArea } from "@/lib/roles";
import type { Actor } from "../actor";
import type { TenantClient } from "../tenant-context";
import { assertRole, type AccessContext } from "./audit";

/**
 * A page's own door: refuses, with ACCESS_DENIED in the trail, a person
 * whose role does not open `area`. The page then says so in words
 * instead of failing on its first read.
 */
export type AccessDal = {
  require(area: RoleArea): Promise<void>;
};

export function makeAccessDal(tx: TenantClient, actor: Actor, context: AccessContext): AccessDal {
  return {
    async require(area) {
      await assertRole(actor, context, ["OWNER", "ADMIN", "STAFF", "DRIVER"], "Tenant", null, area);
    },
  };
}
