import { getPrisma } from "./client";
import type { Prisma } from "@/generated/prisma/client";

/**
 * Opening a tenant context.
 *
 * Every query that touches a business table goes through here. The tenant id
 * is pushed into a transaction-local Postgres setting that the row-level
 * security policies read, so the filtering happens in the database and there
 * is no WHERE clause for application code to forget.
 *
 * ---------------------------------------------------------------------------
 * WHY IT IS ALWAYS A TRANSACTION, AND ALWAYS `set_config(..., true)`
 * ---------------------------------------------------------------------------
 *
 * The third argument to set_config is `is_local`. True scopes the setting to
 * the current transaction; it is gone the moment the transaction ends.
 *
 * A plain `SET app.tenant_id = ...` is session-scoped instead, and survives
 * the request. Connections are pooled — by the adapter here, and by Supabase's
 * pooler in front of it — so the next request to borrow that connection would
 * inherit the previous request's tenant. Two parlours, one connection, no
 * error message, and the first anybody hears of it is a family's record
 * appearing in the wrong system.
 *
 * ---------------------------------------------------------------------------
 * WHY `set_config` AND NOT `SET`
 * ---------------------------------------------------------------------------
 *
 * `SET` takes a literal, so passing a variable means building SQL by string
 * concatenation. `set_config` is an ordinary function whose argument binds as
 * a parameter. The tenant id arrives from a signed session rather than from
 * user input, so this is defence in depth rather than the front line — but the
 * front line is exactly the sort of thing that gets refactored.
 */

/** A transaction with the tenant context already open. */
export type TenantClient = Prisma.TransactionClient;

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` with `app.tenant_id` set for the duration of one transaction.
 *
 * Rejects anything that is not a UUID before it reaches the database. Postgres
 * would reject it too, at the `::uuid` cast inside app_current_tenant(), but
 * that failure surfaces as a policy evaluation error from somewhere deep in a
 * query and is miserable to read.
 */
export async function withTenant<T>(
  tenantId: string,
  fn: (tx: TenantClient) => Promise<T>,
): Promise<T> {
  if (!UUID.test(tenantId)) {
    throw new Error(`withTenant: ${JSON.stringify(tenantId)} is not a tenant id.`);
  }

  return getPrisma().$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    return fn(tx);
  });
}

/**
 * The tenant Postgres currently believes it is serving.
 *
 * Only useful for assertions and diagnostics — application code should carry
 * the tenant id it already has rather than asking the database for it. Returns
 * null outside a tenant context, which is what every policy sees in that case.
 */
export async function currentTenant(tx: TenantClient): Promise<string | null> {
  const rows = await tx.$queryRaw<
    Array<{ tenant: string | null }>
  >`SELECT app_current_tenant()::text AS tenant`;
  return rows[0]?.tenant ?? null;
}
