-- A stream address a person attaches to a family page after it is published.
-- The page shows the link. This database does not store or play the video.
-- The lookup still returns one row for one token. The address is one extra
-- key on the snapshot the family already receives, so the return columns
-- stay the same. A host the parlour did not choose is refused in the app
-- before the link is written, and again before it is shown.

ALTER TABLE "TributePage"
  ADD COLUMN "streamUrl" TEXT;

ALTER TABLE "TributePage"
  ADD CONSTRAINT "TributePage_streamUrl_https"
  CHECK ("streamUrl" IS NULL OR "streamUrl" LIKE 'https://%');

SELECT app_install_auth_lookup(
$lookup$
CREATE OR REPLACE FUNCTION app_lookup_tribute_page(p_token text)
  RETURNS TABLE (
    snapshot jsonb,
    "publishedAt" timestamp,
    "revokedAt" timestamp
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT
      CASE
        WHEN p."streamUrl" IS NULL THEN p.snapshot
        ELSE p.snapshot || jsonb_build_object('streamUrl', p."streamUrl")
      END,
      p."publishedAt",
      p."revokedAt"
    FROM "TributePage" p
    WHERE p.token = p_token
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for a family tribute link: one token in, at most one frozen wording out, before any tenant context exists. A stream address the parlour attached is one key on that snapshot. The caller has the link and no account. Owned by postgres because FORCE RLS means an app_migrator-owned definer sees nothing. Returns the page already published, not the live case. Widening it is the boundary failing open.'
);
