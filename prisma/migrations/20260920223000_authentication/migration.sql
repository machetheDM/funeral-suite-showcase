-- Authentication: a tenant-scoped Session, and the two pre-context lookups.
--
-- Handwritten. Prisma can express the table; it cannot express row-level
-- security or SECURITY DEFINER. Do not regenerate this file.
--
-- ---------------------------------------------------------------------------
-- WHY TWO SECURITY DEFINER FUNCTIONS, AND WHY THEY ARE OWNED BY POSTGRES
-- ---------------------------------------------------------------------------
--
-- Login and cookie restore both happen before `app.tenant_id` exists.
-- User.email is globally unique for that reason, and Session.tokenHash is
-- unique globally for the same reason. The sanctioned way to find the row
-- without opening a tenant context is a narrow SECURITY DEFINER function
-- returning at most one row.
--
-- FORCE ROW LEVEL SECURITY means even the table owner is subject to the
-- tenant policy. A function owned by app_migrator therefore sees nothing
-- when the GUC is unset — empirically verified: `SELECT count(*) FROM "User"`
-- inside such a function returns 0, and `SET row_security = off` raises
-- because FORCE forbids the owner from turning RLS off. Without a superuser-
-- owned function, login cannot find anyone, and the tempting "fix" is
-- dropping FORCE or adding BYPASSRLS, both of which are the boundary failing
-- open.
--
-- We will not add BYPASSRLS to any role, and we will not write the tenant
-- policy TO app_user. The lookups run as postgres, return one row, and
-- grant EXECUTE only to app_user. Widening either function — extra
-- arguments, a second query, a dump of a table — is the boundary failing
-- open.
--
-- SET search_path = public is load-bearing: without it a caller can create
-- a spoof "User" table on an earlier path and hijack the definer.
--
-- Migrations connect as app_migrator and cannot CREATE FUNCTION as postgres,
-- so they go through app_install_auth_lookup, defined in db/init/01-roles.sql
-- as the superuser. That helper refuses any name other than the two below.

-- ---------------------------------------------------------------------------
-- Session: tenant-scoped, hashed token, rotatable
-- ---------------------------------------------------------------------------

CREATE TABLE "Session" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Session_tokenHash_key" ON "Session"("tokenHash");
CREATE INDEX "Session_tenantId_idx" ON "Session"("tenantId");
CREATE INDEX "Session_userId_idx" ON "Session"("userId");

ALTER TABLE "Session" ADD CONSTRAINT "Session_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('Session');

-- ---------------------------------------------------------------------------
-- Pre-context lookups
-- ---------------------------------------------------------------------------

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_user_for_login(p_email text)
  RETURNS TABLE (
    id uuid,
    "tenantId" uuid,
    email text,
    name text,
    "passwordHash" text,
    role "UserRole",
    "disabledAt" timestamp
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT u.id, u."tenantId", u.email, u.name, u."passwordHash", u.role, u."disabledAt"
    FROM "User" u
    WHERE u.email = p_email
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for login: one email in, at most one user row out, before any tenant context exists. Owned by postgres because FORCE RLS means an app_migrator-owned definer sees nothing. SET search_path = public so a caller cannot hijack it with a spoof User table. Widening this function is the boundary failing open.'
);

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_session_for_auth(p_token_hash text)
  RETURNS TABLE (
    id uuid,
    "tenantId" uuid,
    "userId" uuid,
    "expiresAt" timestamp,
    "revokedAt" timestamp,
    email text,
    name text,
    role "UserRole",
    "disabledAt" timestamp
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT s.id, s."tenantId", s."userId", s."expiresAt", s."revokedAt",
           u.email, u.name, u.role, u."disabledAt"
    FROM "Session" s
    JOIN "User" u ON u.id = s."userId"
    WHERE s."tokenHash" = p_token_hash
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for cookie restore: one token hash in, at most one session+user row out, before any tenant context exists. Same ownership, search_path and grant rules as app_lookup_user_for_login. A Session table with RLS has the same pre-context problem as User; reading either with the migrator URL, or shipping Session without tenantId, is the hole this function exists to avoid. Widening it is the boundary failing open.'
);
