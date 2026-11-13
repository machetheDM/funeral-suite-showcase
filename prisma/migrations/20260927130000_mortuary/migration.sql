-- Phase 1, sixth vertical slice: mortuary register.
--
-- PLAN.md asks who is in the cold room, since when, and where they go next.
-- A flag on Case or Deceased would be a stored "current location" that drifts
-- the moment someone is released and the flag is not cleared. Occupancy is
-- derived: a stay with releasedAt null is still in the room.
--
-- Named Staff / Vehicle FKs and capacity clashes stay later on the spine.
-- This table does not count shelves or hearses. Location is a label so two
-- bodies in one room both show up; hiding the second is how Saturday's cold
-- room looks empty of the problem.
--
-- Handwritten. New tenant tables go through app_secure_tenant_table so they
-- cannot ship without FORCE RLS and a RESTRICTIVE tenant policy. A table
-- added here without that call fails rls-structure.test.ts.

-- ---------------------------------------------------------------------------
-- MortuaryStay — one period a body spends in this parlour's cold room
-- ---------------------------------------------------------------------------

CREATE TABLE "MortuaryStay" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    -- Shelf or room name. Not a capacity counter; clashes of count are later.
    "location" TEXT NOT NULL,
    -- Where they go after this room. Blank would leave the register unable
    -- to answer the question it exists for.
    "nextDestination" TEXT NOT NULL,
    "admittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Null while they are still in. Setting it is what takes them off the
    -- "who is in" list. A separate boolean would disagree with this column.
    "releasedAt" TIMESTAMP(3),
    "admittedByUserId" UUID,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MortuaryStay_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MortuaryStay_location_present" CHECK (length(btrim("location")) > 0),
    CONSTRAINT "MortuaryStay_next_present" CHECK (length(btrim("nextDestination")) > 0),
    CONSTRAINT "MortuaryStay_release_not_before_admission"
      CHECK ("releasedAt" IS NULL OR "releasedAt" >= "admittedAt")
);

-- One open stay per case. Two open rows would show the same person twice
-- and staff would not know which shelf is real.
CREATE UNIQUE INDEX "MortuaryStay_tenantId_caseId_open_key"
  ON "MortuaryStay" ("tenantId", "caseId")
  WHERE "releasedAt" IS NULL;

CREATE INDEX "MortuaryStay_tenantId_idx" ON "MortuaryStay"("tenantId");
CREATE INDEX "MortuaryStay_tenantId_caseId_idx" ON "MortuaryStay"("tenantId", "caseId");
CREATE INDEX "MortuaryStay_tenantId_admittedAt_idx" ON "MortuaryStay"("tenantId", "admittedAt");
CREATE INDEX "MortuaryStay_tenantId_admittedByUserId_idx"
  ON "MortuaryStay"("tenantId", "admittedByUserId");
-- The register reads open stays oldest-first. Without this, that list scans
-- every historical release on a busy Saturday.
CREATE INDEX "MortuaryStay_tenantId_open_admittedAt_idx"
  ON "MortuaryStay" ("tenantId", "admittedAt")
  WHERE "releasedAt" IS NULL;

ALTER TABLE "MortuaryStay"
  ADD CONSTRAINT "MortuaryStay_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MortuaryStay"
  ADD CONSTRAINT "MortuaryStay_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MortuaryStay"
  ADD CONSTRAINT "MortuaryStay_admittedByUserId_fkey"
  FOREIGN KEY ("admittedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('MortuaryStay');
