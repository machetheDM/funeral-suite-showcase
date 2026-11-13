-- Phase 1, first vertical slice: the night-call case file.
--
-- PLAN.md demo beat 00:00 — a first call becomes a case with the deceased,
-- the informant, and a collection job. WhatsApp intake and photographed-ID
-- extraction are Phase 3; quotation printing and the rest of first-call-to-
-- invoice stay on the Phase 1 spine but outside this slice.
--
-- Handwritten. New tenant tables go through app_secure_tenant_table so they
-- cannot ship without FORCE RLS and a RESTRICTIVE tenant policy. A table
-- added here without that call fails rls-structure.test.ts the same way a
-- Phase 0 table would.
--
-- Existing Case rows carried only deceasedName. That name moves onto
-- Deceased; the column is dropped after the backfill so list screens cannot
-- drift from the person record.

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

CREATE TYPE "CaseStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'CLOSED');
CREATE TYPE "CollectionJobStatus" AS ENUM ('PENDING', 'ASSIGNED', 'DONE', 'CANCELLED');

ALTER TYPE "AuditAction" ADD VALUE 'ACCESS_DENIED';

-- ---------------------------------------------------------------------------
-- Case: status + first-call notes; deceasedName moves to Deceased
-- ---------------------------------------------------------------------------

ALTER TABLE "Case" ADD COLUMN "status" "CaseStatus" NOT NULL DEFAULT 'OPEN';
ALTER TABLE "Case" ADD COLUMN "firstCallNotes" TEXT;

CREATE INDEX "Case_tenantId_status_idx" ON "Case"("tenantId", "status");

-- ---------------------------------------------------------------------------
-- Deceased
-- ---------------------------------------------------------------------------

CREATE TABLE "Deceased" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "fullName" TEXT NOT NULL,
    "idNumber" TEXT,
    "dateOfDeath" DATE,
    "placeOfDeath" TEXT,

    CONSTRAINT "Deceased_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Deceased_caseId_key" ON "Deceased"("caseId");
CREATE INDEX "Deceased_tenantId_idx" ON "Deceased"("tenantId");

ALTER TABLE "Deceased"
  ADD CONSTRAINT "Deceased_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Deceased"
  ADD CONSTRAINT "Deceased_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill from the Phase 0 stub column before it goes away.
INSERT INTO "Deceased" ("id", "tenantId", "caseId", "fullName")
SELECT gen_random_uuid(), "tenantId", "id", "deceasedName"
FROM "Case";

ALTER TABLE "Case" DROP COLUMN "deceasedName";

SELECT app_secure_tenant_table('Deceased');

-- ---------------------------------------------------------------------------
-- Informant
-- ---------------------------------------------------------------------------

CREATE TABLE "Informant" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "fullName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "relationship" TEXT,
    "contactConsent" BOOLEAN NOT NULL,
    "marketingConsent" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "Informant_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Informant_caseId_key" ON "Informant"("caseId");
CREATE INDEX "Informant_tenantId_idx" ON "Informant"("tenantId");

ALTER TABLE "Informant"
  ADD CONSTRAINT "Informant_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Informant"
  ADD CONSTRAINT "Informant_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('Informant');

-- ---------------------------------------------------------------------------
-- CollectionJob
-- ---------------------------------------------------------------------------

CREATE TABLE "CollectionJob" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "collectFrom" TEXT NOT NULL,
    "deliverTo" TEXT NOT NULL,
    "distanceKm" DECIMAL(8,1),
    "notes" TEXT,
    "status" "CollectionJobStatus" NOT NULL DEFAULT 'PENDING',
    "assignedDriverId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CollectionJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CollectionJob_tenantId_idx" ON "CollectionJob"("tenantId");
CREATE INDEX "CollectionJob_tenantId_caseId_idx" ON "CollectionJob"("tenantId", "caseId");
CREATE INDEX "CollectionJob_tenantId_assignedDriverId_idx" ON "CollectionJob"("tenantId", "assignedDriverId");

ALTER TABLE "CollectionJob"
  ADD CONSTRAINT "CollectionJob_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CollectionJob"
  ADD CONSTRAINT "CollectionJob_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CollectionJob"
  ADD CONSTRAINT "CollectionJob_assignedDriverId_fkey"
  FOREIGN KEY ("assignedDriverId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('CollectionJob');
