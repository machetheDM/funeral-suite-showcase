-- Phase 1, second vertical slice: ServiceEvent on the case file.
--
-- PLAN.md demo beat 04:00 — Saturdays pile up. Staff need to see what is
-- already booked on a day before they commit another funeral. Fleet, stock
-- and named staff/vehicle FKs stay later on the spine; this slice records
-- date, venue, cemetery and free-text staff/vehicle notes, and lists a day
-- so clashes are visible.
--
-- Handwritten. New tenant tables go through app_secure_tenant_table so they
-- cannot ship without FORCE RLS and a RESTRICTIVE tenant policy. A table
-- added here without that call fails rls-structure.test.ts.

CREATE TABLE "ServiceEvent" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "venue" TEXT NOT NULL,
    "cemetery" TEXT,
    -- Named Staff / Vehicle rows arrive with fleet and roster tables. Free
    -- text here keeps Saturday scheduling usable without inventing those
    -- tables early; without a place to write who and what, clashes stay
    -- invisible until someone notices two funerals at the same church.
    "staffNotes" TEXT,
    "vehicleNotes" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServiceEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ServiceEvent_tenantId_idx" ON "ServiceEvent"("tenantId");
CREATE INDEX "ServiceEvent_tenantId_caseId_idx" ON "ServiceEvent"("tenantId", "caseId");
CREATE INDEX "ServiceEvent_tenantId_startsAt_idx" ON "ServiceEvent"("tenantId", "startsAt");

ALTER TABLE "ServiceEvent"
  ADD CONSTRAINT "ServiceEvent_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ServiceEvent"
  ADD CONSTRAINT "ServiceEvent_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('ServiceEvent');
