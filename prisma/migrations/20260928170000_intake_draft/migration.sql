-- Phase 3 opening: an intake inbox, with no model in the path.
--
-- A WhatsApp paste or a note sits here until a person accepts it and
-- types the names that open the case. Writing the raw text straight onto
-- a deceased row would put an unconfirmed message into the case file.
-- Discard keeps the row so the parlour can see what was set aside.

CREATE TYPE "IntakeSource" AS ENUM (
    'WHATSAPP',
    'NOTE',
    'DOCUMENT'
);

CREATE TYPE "IntakeStatus" AS ENUM (
    'OPEN',
    'ACCEPTED',
    'DISCARDED'
);

CREATE TABLE "IntakeDraft" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "source" "IntakeSource" NOT NULL,
    "rawText" TEXT NOT NULL,
    "status" "IntakeStatus" NOT NULL DEFAULT 'OPEN',
    "caseId" UUID,
    "acceptedByUserId" UUID,
    "acceptedAt" TIMESTAMP(3),
    "discardedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IntakeDraft_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IntakeDraft_rawText_present" CHECK (length(btrim("rawText")) > 0),
    CONSTRAINT "IntakeDraft_status_shape" CHECK (
        ("status" = 'OPEN' AND "caseId" IS NULL AND "acceptedAt" IS NULL AND "discardedAt" IS NULL)
        OR ("status" = 'ACCEPTED' AND "caseId" IS NOT NULL AND "acceptedAt" IS NOT NULL AND "acceptedByUserId" IS NOT NULL AND "discardedAt" IS NULL)
        OR ("status" = 'DISCARDED' AND "caseId" IS NULL AND "discardedAt" IS NOT NULL AND "acceptedAt" IS NULL)
    )
);

CREATE INDEX "IntakeDraft_tenantId_idx" ON "IntakeDraft"("tenantId");
CREATE INDEX "IntakeDraft_tenantId_status_idx" ON "IntakeDraft"("tenantId", "status");

ALTER TABLE "IntakeDraft"
  ADD CONSTRAINT "IntakeDraft_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "IntakeDraft"
  ADD CONSTRAINT "IntakeDraft_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "IntakeDraft"
  ADD CONSTRAINT "IntakeDraft_acceptedByUserId_fkey"
  FOREIGN KEY ("acceptedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('IntakeDraft');
