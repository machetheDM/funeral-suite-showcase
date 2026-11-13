-- The rest of a parlour's own website, beyond its letterhead.
--
-- Until now www.theirname.co.za showed one card: the letterhead from
-- /branding. A parlour that takes the website gets more than a business
-- card: what to do when somebody has died, the services it offers, its
-- hours, a few words about itself, and, only if the owner chooses, the
-- plans it offers on a page of their own. The owner writes it on /website
-- in the office. docs/PARLOUR-DOMAINS.md is the runbook.
--
-- WHAT IS ENFORCED HERE, AND WHY HERE
--
--   1. ParlourSitePage is a tenant table like any other: FORCE RLS and the
--      restrictive tenant policy, through app_secure_tenant_table.
--
--   2. The public page reads it through a second lookup, beside
--      app_lookup_parlour_site and on the same terms: one host name in, at
--      most one row out, nothing for a withdrawn site, and no id. The
--      letterhead lookup is left exactly as it was, so nothing already
--      deployed changes shape.
--
--   3. Plans are listed only when the owner said so (showPlans) and only
--      with the line that says who carries the cover (plansDisclosure).
--      Funeral cover is a financial product; a page that lists premiums
--      without saying who the insurer or the authorised provider is would
--      be the parlour's advertising failing the rule, made by us. So the
--      check refuses the one without the other, and the lookup returns no
--      plans at all unless both are there. Only plans on offer are listed,
--      and only what a plan's card already shows a member: name, tier,
--      premium, cover and benefit lines. No id and no count of members.
--
--   4. The colour is one of five named palettes, never a colour code the
--      owner types. Each was checked for contrast on its own
--      (src/lib/parlour-site-page.test.ts), and a typed one would be a
--      page somebody cannot read on a cheap phone in the sun.
--
--   5. Each list is shaped the way Plan.benefits is: a bounded number of
--      single lines of bounded length, none of them blank. The page is read
--      on a phone, and a line that is a paragraph breaks it.
--
--   6. Funeral notices. A family page (TributePage) is private to whoever
--      holds its link. Listing it on the parlour's website makes it public,
--      so it is listed only when somebody in the family asked, and the
--      listing records who asked and which member of staff listed it. The
--      check below refuses a listing without both. The lookup shows a
--      listing for thirty days and never one whose page was withdrawn, so
--      withdrawing the page takes the notice down with it. A notice carries
--      the name on the page and a link to it, and nothing about when or
--      where the funeral is: the family's words on the page say that if they
--      chose to, and a time and place published by the parlour is an
--      invitation to whoever watches for empty houses on a funeral day.
--
-- Handwritten.

-- ---------------------------------------------------------------------------
-- Before anything: the roles file has been run again
-- ---------------------------------------------------------------------------
--
-- The lookup is installed through app_install_auth_lookup, which refuses a
-- name it does not know. A database made before this migration has an
-- installer that does not know app_lookup_parlour_site_page until
-- db/hosted/01-roles.sql is run again on it, as its admin role
-- (docs/DEPLOY.md, step 2). Checked first, so such a database stops before
-- a table is made, with a sentence that says what to do.
--
-- Prisma records a stopped attempt as failed. Nothing was made, so:
--   npx prisma migrate resolve --rolled-back 20261030090000_parlour_site_page
-- then migrate again.

DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'app_install_auth_lookup'
      AND pg_get_functiondef(p.oid) LIKE '%parlour_site_page%'
  ) THEN
    RAISE EXCEPTION
      'app_install_auth_lookup does not allow app_lookup_parlour_site_page yet. Run db/hosted/01-roles.sql as the database''s admin role (on a local Docker volume, db/init/01-roles.sql as postgres), then npx prisma migrate resolve --rolled-back 20261030090000_parlour_site_page, then migrate again.';
  END IF;
END;
$guard$;

-- ---------------------------------------------------------------------------
-- The table
-- ---------------------------------------------------------------------------

-- At most p_count lines, each one line of 1 to p_length characters.
CREATE FUNCTION app_site_lines_shaped(p_lines text[], p_count int, p_length int) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = public
  AS $fn$
    SELECT cardinality(p_lines) <= p_count
       AND NOT EXISTS (
         SELECT 1 FROM unnest(p_lines) AS l(line)
          WHERE l.line IS NULL
             OR length(btrim(l.line)) = 0
             OR length(l.line) > p_length
             OR l.line ~ '[\r\n]'
       )
  $fn$;

CREATE TABLE "ParlourSitePage" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  -- A few paragraphs in the parlour's own words. Blank lines split them.
  "about" TEXT,
  "services" TEXT[] NOT NULL DEFAULT '{}',
  -- One line a row: "Monday to Friday, 08:00 to 17:00".
  "hours" TEXT[] NOT NULL DEFAULT '{}',
  "languages" TEXT,
  -- The phone is answered at any hour. Said on the page only when true.
  "answersDayAndNight" BOOLEAN NOT NULL DEFAULT false,
  "showPlans" BOOLEAN NOT NULL DEFAULT false,
  -- Who carries the cover, in the words the parlour's underwriter or
  -- licence requires. Printed under every plan on the page.
  "plansDisclosure" TEXT,
  -- One of the palettes in src/lib/parlour-site-page.ts (SITE_THEMES).
  "theme" TEXT NOT NULL DEFAULT 'charcoal',
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedByUserId" UUID,
  CONSTRAINT "ParlourSitePage_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ParlourSitePage_about_shaped" CHECK (
    "about" IS NULL OR length(btrim("about")) BETWEEN 1 AND 1500
  ),
  CONSTRAINT "ParlourSitePage_services_shaped" CHECK (app_site_lines_shaped("services", 12, 80)),
  CONSTRAINT "ParlourSitePage_hours_shaped" CHECK (app_site_lines_shaped("hours", 7, 80)),
  CONSTRAINT "ParlourSitePage_languages_shaped" CHECK (
    "languages" IS NULL OR (length(btrim("languages")) BETWEEN 1 AND 120 AND "languages" !~ '[\r\n]')
  ),
  CONSTRAINT "ParlourSitePage_disclosure_shaped" CHECK (
    "plansDisclosure" IS NULL OR length(btrim("plansDisclosure")) BETWEEN 20 AND 400
  ),
  CONSTRAINT "ParlourSitePage_theme_known" CHECK (
    "theme" IN ('charcoal', 'forest', 'navy', 'burgundy', 'earth')
  ),
  -- No premium on a public page without the line that says who carries it.
  CONSTRAINT "ParlourSitePage_plans_need_disclosure" CHECK (
    NOT "showPlans" OR "plansDisclosure" IS NOT NULL
  )
);

CREATE UNIQUE INDEX "ParlourSitePage_tenantId_key" ON "ParlourSitePage"("tenantId");
CREATE INDEX "ParlourSitePage_tenantId_idx" ON "ParlourSitePage"("tenantId");

ALTER TABLE "ParlourSitePage"
  ADD CONSTRAINT "ParlourSitePage_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ParlourSitePage"
  ADD CONSTRAINT "ParlourSitePage_updatedByUserId_fkey"
  FOREIGN KEY ("updatedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('ParlourSitePage');

-- ---------------------------------------------------------------------------
-- Funeral notices: a family page listed on the website
-- ---------------------------------------------------------------------------

ALTER TABLE "TributePage"
  ADD COLUMN "siteListedAt" TIMESTAMP(3),
  ADD COLUMN "siteListedByUserId" UUID,
  -- Who in the family asked, as they gave their name.
  ADD COLUMN "siteAskedBy" TEXT,
  ADD COLUMN "siteUnlistedAt" TIMESTAMP(3);

ALTER TABLE "TributePage"
  ADD CONSTRAINT "TributePage_siteListedByUserId_fkey"
  FOREIGN KEY ("siteListedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Never listed, or listed with who asked and who listed it. Taking it off
-- comes after listing it.
ALTER TABLE "TributePage"
  ADD CONSTRAINT "TributePage_site_listing_shaped" CHECK (
    ("siteListedAt" IS NULL AND "siteAskedBy" IS NULL AND "siteListedByUserId" IS NULL AND "siteUnlistedAt" IS NULL)
    OR (
      "siteListedAt" IS NOT NULL
      AND "siteListedByUserId" IS NOT NULL
      AND "siteAskedBy" IS NOT NULL
      AND length(btrim("siteAskedBy")) BETWEEN 1 AND 120
      AND "siteAskedBy" !~ '[\r\n]'
      AND ("siteUnlistedAt" IS NULL OR "siteUnlistedAt" >= "siteListedAt")
    )
  );

-- ---------------------------------------------------------------------------
-- The lookup
-- ---------------------------------------------------------------------------

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_parlour_site_page(p_host text)
  RETURNS TABLE (
    about text,
    services text[],
    hours text[],
    languages text,
    "answersDayAndNight" boolean,
    "plansDisclosure" text,
    theme text,
    plans jsonb,
    notices jsonb
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT
      p.about,
      coalesce(p.services, '{}'),
      coalesce(p.hours, '{}'),
      p.languages,
      coalesce(p."answersDayAndNight", false),
      CASE WHEN p."showPlans" THEN p."plansDisclosure" END,
      coalesce(p.theme, 'charcoal'),
      CASE WHEN p."showPlans" AND p."plansDisclosure" IS NOT NULL THEN (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'name', pl.name,
                 'tier', pl.tier,
                 'monthlyPremiumCents', pl."monthlyPremiumCents",
                 'coverAmountCents', pl."coverAmountCents",
                 'benefits', to_jsonb(pl.benefits)
               )), '[]'::jsonb)
        FROM "Plan" pl
        WHERE pl."tenantId" = s."tenantId" AND pl."retiredAt" IS NULL
      ) END,
      (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'name', t.snapshot->>'deceasedName',
                 -- Stored in UTC without a zone; said so, so a reader
                 -- in any zone reads the same moment.
                 'listedAt', t."siteListedAt" AT TIME ZONE 'UTC',
                 'token', t.token
               ) ORDER BY t."siteListedAt" DESC), '[]'::jsonb)
        FROM "TributePage" t
        WHERE t."tenantId" = s."tenantId"
          AND t."siteListedAt" IS NOT NULL
          AND t."siteUnlistedAt" IS NULL
          AND t."revokedAt" IS NULL
          -- app_now_utc()'s rule written out: on a hosted database the
          -- lookups' owner may not execute that function.
          AND t."siteListedAt" > (now() AT TIME ZONE 'UTC') - interval '30 days'
          AND t.snapshot->>'deceasedName' IS NOT NULL
      )
    FROM "ParlourSite" s
    -- A site whose owner has written nothing yet still has its notices.
    LEFT JOIN "ParlourSitePage" p ON p."tenantId" = s."tenantId"
    WHERE s."withdrawnAt" IS NULL
      AND (s.domain = p_host OR 'www.' || s.domain = p_host)
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for the rest of a parlour''s own website: one host name in, at most one row out, before any tenant context exists. Returns the words and colour the owner chose on /website and, only when the owner chose to list them with the line saying who carries the cover, the plans on offer as name, tier, premium, cover and benefits; and the family pages a family asked to have listed in the last thirty days, as the name on the page, when it was listed and its link. No id, no member, no count, and nothing of a withdrawn page. A withdrawn site answers nothing. Widening it is the boundary failing open.'
);

-- Where the lookups' owner is not a superuser (a hosted Postgres), it can
-- read these two tables only because of these grants. ParlourSite was
-- granted by 20261007140000, and TributePage by 20261003090000, which says
-- why.
SELECT app_let_lookups_read('ParlourSitePage');
SELECT app_let_lookups_read('Plan');
