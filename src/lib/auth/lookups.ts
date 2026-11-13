import { getPrisma } from "@/lib/db/client";
import type { UserRole } from "@/generated/prisma/client";
import { DEFAULT_SITE_THEME, isSiteTheme, siteNoticesFrom, sitePlansFrom, type SitePageView } from "@/lib/parlour-site-page";

/**
 * Calls the SECURITY DEFINER lookups as app_user.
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

export type CertificateVerifyRow = {
  snapshot: unknown;
  issuedAt: Date;
  revokedAt: Date | null;
};

/**
 * One token, one frozen certificate. Called with no tenant context, on the
 * app_user connection. The function is the only way past RLS for a person
 * who has the paper and no account.
 */
export type TributePageRow = {
  snapshot: unknown;
  publishedAt: Date;
  revokedAt: Date | null;
};

/**
 * One token, one frozen tribute page. Called with no tenant context, on the
 * app_user connection. The function is the only way past RLS for a person
 * who has the link and no account.
 */
export async function lookupTributePage(token: string): Promise<TributePageRow | null> {
  const rows = await getPrisma().$queryRaw<
    { snapshot: unknown; publishedAt: Date | string; revokedAt: Date | string | null }[]
  >`
    SELECT snapshot, "publishedAt", "revokedAt"
    FROM app_lookup_tribute_page(${token})
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    snapshot: row.snapshot,
    publishedAt: asDate(row.publishedAt) ?? new Date(0),
    revokedAt: asDate(row.revokedAt),
  };
}

export async function lookupCertificateForVerify(token: string): Promise<CertificateVerifyRow | null> {
  const rows = await getPrisma().$queryRaw<
    { snapshot: unknown; issuedAt: Date | string; revokedAt: Date | string | null }[]
  >`
    SELECT snapshot, "issuedAt", "revokedAt"
    FROM app_lookup_certificate_for_verify(${token})
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    snapshot: row.snapshot,
    issuedAt: asDate(row.issuedAt) ?? new Date(0),
    revokedAt: asDate(row.revokedAt),
  };
}

export type ParlourSiteRow = {
  legalName: string;
  address: string;
  phone: string;
  email: string | null;
  registrationNo: string | null;
  tagline: string | null;
};

/**
 * One host name, one parlour's letterhead. Called with no tenant context,
 * on the app_user connection, for somebody who typed the parlour's address.
 * The function is the only way past RLS for them, and it returns the six
 * letterhead fields and no id.
 */
export async function lookupParlourSite(host: string): Promise<ParlourSiteRow | null> {
  if (!host) return null;
  const rows = await getPrisma().$queryRaw<ParlourSiteRow[]>`
    SELECT "legalName", address, phone, email, "registrationNo", tagline
    FROM app_lookup_parlour_site(${host})
  `;
  return rows[0] ?? null;
}

/**
 * The rest of that parlour's website: the words the owner wrote on /website,
 * the plans on offer only if the owner chose to list them with the line that
 * says who carries the cover, and the funeral notices families asked for.
 * Null when the site is not published. A parlour whose owner has written
 * nothing yet gets the defaults: no sections, its notices, the first colour.
 */
export async function lookupParlourSitePage(host: string): Promise<SitePageView | null> {
  if (!host) return null;
  const rows = await getPrisma().$queryRaw<
    {
      about: string | null;
      services: string[];
      hours: string[];
      languages: string | null;
      answersDayAndNight: boolean;
      plansDisclosure: string | null;
      theme: string | null;
      plans: unknown;
      notices: unknown;
    }[]
  >`
    SELECT about, services, hours, languages, "answersDayAndNight", "plansDisclosure", theme, plans, notices
    FROM app_lookup_parlour_site_page(${host})
  `;
  const row = rows[0];
  if (!row) return null;
  const plans = row.plansDisclosure ? sitePlansFrom(row.plans) : null;
  // A colour this code does not know draws in the default rather than not at all.
  const theme = isSiteTheme(row.theme) ? row.theme : DEFAULT_SITE_THEME;
  return {
    ...row,
    theme,
    plansDisclosure: plans ? row.plansDisclosure : null,
    plans,
    notices: siteNoticesFrom(row.notices),
  };
}

/**
 * That parlour's logo for its website (migration 20261105150000): the PNG
 * and its hash. Null when the site is not published or has no logo.
 */
export async function lookupParlourLogo(host: string): Promise<{ data: Uint8Array; sha256: string } | null> {
  if (!host) return null;
  const rows = await getPrisma().$queryRaw<{ data: Uint8Array; sha256: string }[]>`
    SELECT data, sha256 FROM app_lookup_parlour_logo(${host})
  `;
  return rows[0] ?? null;
}

/**
 * The member app's three lookups (migration 20261007120000). Each takes a
 * hash and returns ids and times: no name, and never the PIN hash, which is
 * read inside the parlour once the lookup has said which parlour that is.
 */
export type MemberAccessCodeRow = {
  id: string;
  tenantId: string;
  memberId: string;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
};

export type MemberDeviceRow = {
  id: string;
  tenantId: string;
  memberId: string;
  expiresAt: Date;
  revokedAt: Date | null;
};

export type MemberSessionRow = {
  id: string;
  tenantId: string;
  memberId: string;
  deviceId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  deviceExpiresAt: Date;
  deviceRevokedAt: Date | null;
};

type Raw<T> = { [K in keyof T]: T[K] extends Date ? Date | string : T[K] extends Date | null ? Date | string | null : T[K] };

export async function lookupMemberAccessCode(codeHash: string): Promise<MemberAccessCodeRow | null> {
  const rows = await getPrisma().$queryRaw<Raw<MemberAccessCodeRow>[]>`
    SELECT id, "tenantId", "memberId", "expiresAt", "usedAt", "revokedAt"
    FROM app_lookup_member_access_code(${codeHash})
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    expiresAt: asDate(row.expiresAt) ?? new Date(0),
    usedAt: asDate(row.usedAt),
    revokedAt: asDate(row.revokedAt),
  };
}

export async function lookupMemberDevice(tokenHash: string): Promise<MemberDeviceRow | null> {
  const rows = await getPrisma().$queryRaw<Raw<MemberDeviceRow>[]>`
    SELECT id, "tenantId", "memberId", "expiresAt", "revokedAt"
    FROM app_lookup_member_device(${tokenHash})
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    expiresAt: asDate(row.expiresAt) ?? new Date(0),
    revokedAt: asDate(row.revokedAt),
  };
}

export async function lookupMemberSession(tokenHash: string): Promise<MemberSessionRow | null> {
  const rows = await getPrisma().$queryRaw<Raw<MemberSessionRow>[]>`
    SELECT id, "tenantId", "memberId", "deviceId", "expiresAt", "revokedAt",
           "deviceExpiresAt", "deviceRevokedAt"
    FROM app_lookup_member_session(${tokenHash})
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    expiresAt: asDate(row.expiresAt) ?? new Date(0),
    revokedAt: asDate(row.revokedAt),
    deviceExpiresAt: asDate(row.deviceExpiresAt) ?? new Date(0),
    deviceRevokedAt: asDate(row.deviceRevokedAt),
  };
}
