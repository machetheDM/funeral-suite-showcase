-- Phase 1, fourth vertical slice: Document pack and quotation branding.
--
-- PLAN.md scope lists intake / quotation / contract / burial order /
-- programme / invoice. The demo milestone prints a quotation with the
-- parlour's letterhead. Without a Document row and branding fields, a
-- quote is either a live screen that rewrites when lines change, or a
-- PDF nobody can defend later.
--
-- Tenant itself stays SELECT-only for app_user (provisioning is an
-- operator action). Branding is a separate tenant-scoped table staff can
-- update — otherwise letterhead would require a migrator round-trip.
--
-- Payment recording stays later on the spine. This slice issues documents
-- and prints quotes; it does not record money events.
--
-- Handwritten. New tenant tables go through app_secure_tenant_table so they
-- cannot ship without FORCE RLS and a RESTRICTIVE tenant policy. A table
-- added here without that call fails rls-structure.test.ts.

CREATE TYPE "DocumentKind" AS ENUM (
    'INTAKE',
    'QUOTE',
    'CONTRACT',
    'BURIAL_ORDER',
    'PROGRAMME',
    'INVOICE'
);

-- ---------------------------------------------------------------------------
-- TenantBranding — letterhead the family sees on a printed quote
-- ---------------------------------------------------------------------------

CREATE TABLE "TenantBranding" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    -- Trading name on paper. May match Tenant.name; kept separate so a DEMO
    -- suffix on the tenant row does not have to appear on every quote.
    "legalName" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "email" TEXT,
    "registrationNo" TEXT,
    "tagline" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TenantBranding_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TenantBranding_tenantId_key" ON "TenantBranding"("tenantId");
CREATE INDEX "TenantBranding_tenantId_idx" ON "TenantBranding"("tenantId");

ALTER TABLE "TenantBranding"
  ADD CONSTRAINT "TenantBranding_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('TenantBranding');

-- ---------------------------------------------------------------------------
-- Document — issued paperwork attached to a case
-- ---------------------------------------------------------------------------

CREATE TABLE "Document" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "kind" "DocumentKind" NOT NULL,
    "title" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issuedByUserId" UUID,
    -- Frozen at issue time (lines, totals, letterhead copy). Without a
    -- snapshot, reprinting a quote after a line edit would rewrite what
    -- the family was shown — indefensible when they dispute the paper.
    "snapshot" JSONB,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Document_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Document_tenantId_idx" ON "Document"("tenantId");
CREATE INDEX "Document_tenantId_caseId_idx" ON "Document"("tenantId", "caseId");
CREATE INDEX "Document_tenantId_kind_idx" ON "Document"("tenantId", "kind");
CREATE INDEX "Document_tenantId_issuedByUserId_idx" ON "Document"("tenantId", "issuedByUserId");

ALTER TABLE "Document"
  ADD CONSTRAINT "Document_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Document"
  ADD CONSTRAINT "Document_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Document"
  ADD CONSTRAINT "Document_issuedByUserId_fkey"
  FOREIGN KEY ("issuedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('Document');
