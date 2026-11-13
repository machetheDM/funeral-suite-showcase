-- A parlour's own website: www.theirname.co.za answered by this app.
--
-- A parlour that takes the deal gets its domain pointed here, and the page
-- that answers carries what the parlour already set as its letterhead on
-- /branding: its name, address, phone, email and tagline. Nothing else. No
-- case, no member, no person. docs/PARLOUR-DOMAINS.md is the runbook.
--
-- WHAT IS ENFORCED HERE, AND WHY HERE
--
--   1. ParlourSite is a tenant table like any other: FORCE RLS and the
--      restrictive tenant policy, through app_secure_tenant_table.
--
--   2. A visitor has no account and the parlour is not known until the
--      host name is read, so the page reads through a lookup, the same way
--      a tribute link does: one host name in, at most one letterhead out.
--      It returns the six letterhead fields and no id, so the page cannot
--      go on to ask anything else about that parlour.
--
--   3. A withdrawn site answers nothing. Withdrawing is how a parlour that
--      leaves stops being shown, before its domain is pointed elsewhere.
--
--   4. One site per parlour and one parlour per domain, by unique keys.
--      The domain is stored bare and lowercase; the check below refuses
--      anything with a scheme, a "www.", a port or a capital, because a
--      lookup that compared a different spelling would answer nothing and
--      nobody would know why.
--
-- Handwritten.

-- ---------------------------------------------------------------------------
-- Before anything: the roles file has been run again
-- ---------------------------------------------------------------------------
--
-- The lookup is installed through app_install_auth_lookup, which refuses a
-- name it does not know. A database made before this migration has an
-- installer that does not know app_lookup_parlour_site until
-- db/hosted/01-roles.sql is run again on it, as its admin role
-- (docs/DEPLOY.md, step 2). Checked first, so such a database stops before
-- a table is made, with a sentence that says what to do.
--
-- Prisma records a stopped attempt as failed. Nothing was made, so:
--   npx prisma migrate resolve --rolled-back 20261007140000_parlour_site
-- then migrate again.

DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'app_install_auth_lookup'
      AND pg_get_functiondef(p.oid) LIKE '%parlour_site%'
  ) THEN
    RAISE EXCEPTION
      'app_install_auth_lookup does not allow app_lookup_parlour_site yet. Run db/hosted/01-roles.sql as the database''s admin role (on a local Docker volume, db/init/01-roles.sql as postgres), then npx prisma migrate resolve --rolled-back 20261007140000_parlour_site, then migrate again.';
  END IF;
END;
$guard$;

-- ---------------------------------------------------------------------------
-- The table
-- ---------------------------------------------------------------------------

CREATE TABLE "ParlourSite" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "domain" TEXT NOT NULL,
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "publishedBy" TEXT NOT NULL,
  "withdrawnAt" TIMESTAMP(3),
  CONSTRAINT "ParlourSite_pkey" PRIMARY KEY ("id"),
  -- Letters, digits and hyphens in dot-separated labels, at least two
  -- labels, lowercase, and not starting with www. The same rule as
  -- parlourDomainProblem in src/lib/parlour-site.ts.
  CONSTRAINT "ParlourSite_domain_bare" CHECK (
    "domain" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
    AND "domain" NOT LIKE 'www.%'
    AND length("domain") <= 253
  )
);

CREATE UNIQUE INDEX "ParlourSite_tenantId_key" ON "ParlourSite"("tenantId");
CREATE UNIQUE INDEX "ParlourSite_domain_key" ON "ParlourSite"("domain");
CREATE INDEX "ParlourSite_tenantId_idx" ON "ParlourSite"("tenantId");

ALTER TABLE "ParlourSite"
  ADD CONSTRAINT "ParlourSite_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('ParlourSite');

-- ---------------------------------------------------------------------------
-- The lookup
-- ---------------------------------------------------------------------------

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_parlour_site(p_host text)
  RETURNS TABLE (
    "legalName" text,
    address text,
    phone text,
    email text,
    "registrationNo" text,
    tagline text
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT b."legalName", b.address, b.phone, b.email, b."registrationNo", b.tagline
    FROM "ParlourSite" s
    JOIN "TenantBranding" b ON b."tenantId" = s."tenantId"
    WHERE s."withdrawnAt" IS NULL
      AND (s.domain = p_host OR 'www.' || s.domain = p_host)
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for a parlour''s own website: one host name in, at most one letterhead out, before any tenant context exists. The caller typed the parlour''s address and has no account. Returns the six letterhead fields the parlour set on /branding and no id. A withdrawn site answers nothing. Widening it is the boundary failing open.'
);

-- Where the lookups' owner is not a superuser (a hosted Postgres), it can
-- read these two tables only because of these grants. Migration
-- 20261003090000 says why.
SELECT app_let_lookups_read('ParlourSite');
SELECT app_let_lookups_read('TenantBranding');
