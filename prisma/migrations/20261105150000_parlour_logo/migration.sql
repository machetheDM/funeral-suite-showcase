-- A parlour's logo, where its first letter in a circle stands in for one now.
--
-- The office header, the member app's sign-in and the parlour's website each
-- draw the parlour's initial in a ring. A parlour being shown the demo
-- expects to see its own mark there, and so does a family opening their
-- cover on a phone. The demo owner uploads it on Demo setup.
--
-- WHAT IS ENFORCED HERE, AND WHY HERE
--
--   1. TenantLogo is a tenant table like any other: FORCE RLS and the
--      restrictive tenant policy, through app_secure_tenant_table, which
--      since 5 November also gives app_demo_reset its DEMO-only policies.
--
--   2. The picture is held in the database, not in a file store. It is at
--      most 256 KB (in practice a few KB: src/lib/parlour-logo.ts draws every
--      upload again as a PNG no larger than 256 pixels a side), one a
--      parlour, and a file store would be a second place for tenant
--      isolation to fail and a new line in the cost table for a few
--      kilobytes.
--
--   3. Only a PNG. The upload is decoded and drawn again before it is
--      stored, so what is kept is pixels the app made, with no metadata (a
--      phone photo's GPS position included) and nothing a browser could run.
--      An SVG is refused at upload: it is a document that can carry script.
--      The checks below hold the stored row to that: the type, the size, and
--      a SHA-256 that is the hash of the bytes it sits beside.
--
--   4. The website reads it through a lookup beside app_lookup_parlour_site
--      and on the same terms: one host name in, at most one row out, nothing
--      for a withdrawn site, and no id. The office and the member app read it
--      inside the parlour's own context, as they read its letterhead.
--
-- Handwritten.

-- ---------------------------------------------------------------------------
-- Before anything: the roles file has been run again
-- ---------------------------------------------------------------------------
--
-- The lookup is installed through app_install_auth_lookup, which refuses a
-- name it does not know. A database made before this migration has an
-- installer that does not know app_lookup_parlour_logo until
-- db/hosted/01-roles.sql is run again on it, as its admin role
-- (docs/DEPLOY.md, step 2). Checked first, so such a database stops before
-- a table is made.
--
-- Prisma records a stopped attempt as failed. Nothing was made, so:
--   npx prisma migrate resolve --rolled-back 20261105150000_parlour_logo
-- then migrate again.

DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'app_install_auth_lookup'
      AND pg_get_functiondef(p.oid) LIKE '%parlour_logo%'
  ) THEN
    RAISE EXCEPTION
      'app_install_auth_lookup does not allow app_lookup_parlour_logo yet. Run db/hosted/01-roles.sql as the database''s admin role (on a local Docker volume, db/init/01-roles.sql as postgres), then npx prisma migrate resolve --rolled-back 20261105150000_parlour_logo, then migrate again.';
  END IF;
END;
$guard$;

-- ---------------------------------------------------------------------------
-- The table
-- ---------------------------------------------------------------------------

CREATE TABLE "TenantLogo" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "contentType" TEXT NOT NULL,
  "data" BYTEA NOT NULL,
  "sha256" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TenantLogo_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TenantLogo_png_only" CHECK ("contentType" = 'image/png'),
  -- The PNG signature, so the type above is what the bytes are.
  CONSTRAINT "TenantLogo_is_png" CHECK (substring("data" from 1 for 8) = '\x89504e470d0a1a0a'::bytea),
  CONSTRAINT "TenantLogo_small" CHECK (octet_length("data") BETWEEN 1 AND 262144),
  CONSTRAINT "TenantLogo_hash_is_of_data" CHECK ("sha256" = encode(sha256("data"), 'hex'))
);

CREATE UNIQUE INDEX "TenantLogo_tenantId_key" ON "TenantLogo"("tenantId");
CREATE INDEX "TenantLogo_tenantId_idx" ON "TenantLogo"("tenantId");

ALTER TABLE "TenantLogo"
  ADD CONSTRAINT "TenantLogo_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('TenantLogo');

-- ---------------------------------------------------------------------------
-- The lookup
-- ---------------------------------------------------------------------------

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_parlour_logo(p_host text)
  RETURNS TABLE (
    "contentType" text,
    data bytea,
    sha256 text
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT l."contentType", l.data, l.sha256
    FROM "ParlourSite" s
    JOIN "TenantLogo" l ON l."tenantId" = s."tenantId"
    WHERE s."withdrawnAt" IS NULL
      AND (s.domain = p_host OR 'www.' || s.domain = p_host)
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for a parlour''s logo on its own website: one host name in, at most one row out, before any tenant context exists. Returns the PNG the parlour uploaded, its type and its hash. No id. A withdrawn site answers nothing. Widening it is the boundary failing open.'
);

-- Where the lookups' owner is not a superuser (a hosted Postgres), it can
-- read this table only because of this grant.
SELECT app_let_lookups_read('TenantLogo');
