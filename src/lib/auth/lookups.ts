import { getPrisma } from "@/lib/db/client";
import type { UserRole } from "@/generated/prisma/client";

/**
 * Calls the two SECURITY DEFINER lookups as app_user.
 *
 * Never MIGRATE_DATABASE_URL. The migrator connection is the schema owner;
 * pointing login at it is the exact mistake that makes FORCE decorative.
 * The functions are the sanctioned way past RLS before a tenant GUC exists.
 */

export type LoginUserRow = {
  id: string;
  tenantId: string;
  email: string;
  name: string;
  passwordHash: string | null;
  role: UserRole;
  disabledAt: Date | null;
};

export type AuthSessionRow = {
  id: string;
  tenantId: string;
  userId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  email: string;
  name: string;
  role: UserRole;
  disabledAt: Date | null;
};

function asDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

export async function lookupUserForLogin(email: string): Promise<LoginUserRow | null> {
  const rows = await getPrisma().$queryRaw<LoginUserRow[]>`
    SELECT id, "tenantId", email, name, "passwordHash", role, "disabledAt"
    FROM app_lookup_user_for_login(${email})
  `;
  const row = rows[0];
  if (!row) return null;
  return { ...row, disabledAt: asDate(row.disabledAt) };
}

export async function lookupSessionForAuth(tokenHash: string): Promise<AuthSessionRow | null> {
  const rows = await getPrisma().$queryRaw<AuthSessionRow[]>`
    SELECT id, "tenantId", "userId", "expiresAt", "revokedAt", email, name, role, "disabledAt"
    FROM app_lookup_session_for_auth(${tokenHash})
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    expiresAt: asDate(row.expiresAt) ?? new Date(0),
    revokedAt: asDate(row.revokedAt),
    disabledAt: asDate(row.disabledAt),
  };
}
