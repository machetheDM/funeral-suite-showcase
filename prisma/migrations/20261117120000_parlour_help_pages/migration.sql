-- The parlour's own answers for its members' assistant (owner's request,
-- 17 November 2026; docs/PLAN.md §4, "An assistant in the member's app").
--
-- The member's assistant already answers from the member's own cover and
-- the plans the parlour lists. What it could not answer was the parlour's
-- general information: when the office is open, where to pay, what papers
-- a claim needs. This gives it two places to read that from, and nothing
-- else:
--
--   1. ParlourHelpPage, new: a short page the owner writes on /website
--      ("How to claim", "Where to pay"). A title and a few paragraphs, in
--      the parlour's own words. It is about the parlour, never a person:
--      there is no column that names a member, a case or a claim, so
--      nothing sensitive can be indexed from it. Written by the owner only
--      (the data layer); held to the member app's wording rules when it is
--      saved (src/lib/parlour-help.ts).
--
--   2. ParlourSitePage, which already holds the parlour's hours, services
--      and languages, written by the owner for the public website. The
--      member's role may now read it. Everything in it is published on
--      the parlour's own website already; a member seeing it in the app
--      learns nothing the street could not.
--
-- Both are facts about the parlour, the same for every member, so the
-- tenant policy alone scopes them, as it does Plan and TenantBranding
-- (MEMBER_TENANT_WIDE in src/lib/db/boundary-checks.ts). A member of
-- another parlour sees neither.
--
-- Handwritten.

CREATE TABLE "ParlourHelpPage" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  -- One line: "How to claim".
  "title" TEXT NOT NULL,
  -- A few short paragraphs. Blank lines split them.
  "body" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedByUserId" UUID,
  CONSTRAINT "ParlourHelpPage_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ParlourHelpPage_title_shaped" CHECK (
    length(btrim("title")) BETWEEN 3 AND 80 AND "title" !~ '[\r\n]'
  ),
  CONSTRAINT "ParlourHelpPage_body_shaped" CHECK (
    length(btrim("body")) BETWEEN 10 AND 1200
  )
);

-- One page per title in a parlour, ignoring case, so an answer that names
-- "How to claim" names one page.
CREATE UNIQUE INDEX "ParlourHelpPage_title_key" ON "ParlourHelpPage"("tenantId", lower(btrim("title")));
CREATE INDEX "ParlourHelpPage_tenantId_idx" ON "ParlourHelpPage"("tenantId");

ALTER TABLE "ParlourHelpPage"
  ADD CONSTRAINT "ParlourHelpPage_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ParlourHelpPage"
  ADD CONSTRAINT "ParlourHelpPage_updatedByUserId_fkey"
  FOREIGN KEY ("updatedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- At most twenty-four pages a parlour. The assistant reads them all for a
-- question; a parlour that needs more is writing a manual, not answers.
CREATE FUNCTION app_help_pages_bounded() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
BEGIN
  IF (SELECT count(*) FROM "ParlourHelpPage" WHERE "tenantId" = NEW."tenantId") >= 24 THEN
    RAISE EXCEPTION 'A parlour keeps at most 24 pages for its members.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "ParlourHelpPage_bounded"
  BEFORE INSERT ON "ParlourHelpPage"
  FOR EACH ROW EXECUTE FUNCTION app_help_pages_bounded();

SELECT app_secure_tenant_table('ParlourHelpPage');

-- A fact about the parlour, read by every member in it.
GRANT SELECT ON "ParlourHelpPage" TO app_member;
CREATE POLICY member_read ON "ParlourHelpPage" AS PERMISSIVE FOR SELECT TO app_member
  USING (true);

-- What the parlour's website already says in public.
GRANT SELECT ON "ParlourSitePage" TO app_member;
CREATE POLICY member_read ON "ParlourSitePage" AS PERMISSIVE FOR SELECT TO app_member
  USING (true);
