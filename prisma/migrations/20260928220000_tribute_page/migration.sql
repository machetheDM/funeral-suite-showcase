-- A page the family opens with a link and no account.
-- The snapshot is the approved wording at publish time. A later draft
-- does not rewrite it. The token is the link; revoking withdraws it.
-- Handwritten. New tenant tables go through app_secure_tenant_table so they
-- get FORCE RLS and the restrictive tenant policy. The public read is a
-- separate postgres-owned lookup, one token in, one snapshot out.

CREATE TABLE "TributePage" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "caseId" UUID NOT NULL,
  "tributeDraftId" UUID NOT NULL,
  "token" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL,
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "publishedByUserId" UUID,
  "revokedAt" TIMESTAMP(3),
  CONSTRAINT "TributePage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TributePage_token_key" ON "TributePage"("token");
CREATE INDEX "TributePage_tenantId_idx" ON "TributePage"("tenantId");
CREATE INDEX "TributePage_tenantId_caseId_idx" ON "TributePage"("tenantId", "caseId");

ALTER TABLE "TributePage"
  ADD CONSTRAINT "TributePage_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TributePage"
  ADD CONSTRAINT "TributePage_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TributePage"
  ADD CONSTRAINT "TributePage_tributeDraftId_fkey"
  FOREIGN KEY ("tributeDraftId") REFERENCES "TributeDraft"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TributePage"
  ADD CONSTRAINT "TributePage_publishedByUserId_fkey"
  FOREIGN KEY ("publishedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('TributePage');

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_tribute_page(p_token text)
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
    SELECT p.snapshot, p."publishedAt", p."revokedAt"
    FROM "TributePage" p
    WHERE p.token = p_token
    LIMIT 1
  $fn$
$lookup$,
  'The sanctioned RLS exception for a family tribute link: one token in, at most one frozen wording out, before any tenant context exists. The caller has the link and no account. Owned by postgres because FORCE RLS means an app_migrator-owned definer sees nothing. Returns the page already published, not the live case. Widening it is the boundary failing open.'
);
