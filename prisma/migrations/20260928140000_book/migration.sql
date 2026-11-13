-- Phase 2, opening slice: the book.
--
-- A member's standing is derived from premium events and the current
-- monthly schedule. A stored "paid up" or "lapsed" flag can be edited
-- until it no longer matches the receipts, and a family asking whether
-- cover was in force then has two answers.
--
-- Dependant removal sets removedAt. Deleting the row would hide who was
-- covered when a later question is asked.
--
-- Handwritten. New tenant tables go through app_secure_tenant_table so they
-- cannot ship without FORCE RLS and a RESTRICTIVE tenant policy.

ALTER TABLE "Member"
  ADD COLUMN "monthlyPremiumCents" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "Member"
  ADD CONSTRAINT "Member_monthlyPremiumCents_nonnegative"
  CHECK ("monthlyPremiumCents" >= 0);

CREATE TYPE "DependantRelation" AS ENUM (
    'SPOUSE',
    'CHILD',
    'PARENT',
    'OTHER'
);

CREATE TYPE "PremiumKind" AS ENUM (
    'RECEIVED',
    'REFUNDED'
);

CREATE TABLE "Dependant" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "fullName" TEXT NOT NULL,
    "relation" "DependantRelation" NOT NULL,
    "removedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Dependant_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Dependant_tenantId_idx" ON "Dependant"("tenantId");
CREATE INDEX "Dependant_tenantId_memberId_idx" ON "Dependant"("tenantId", "memberId");

ALTER TABLE "Dependant"
  ADD CONSTRAINT "Dependant_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Dependant"
  ADD CONSTRAINT "Dependant_memberId_fkey"
  FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "PremiumEvent" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "kind" "PremiumKind" NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "period" TEXT NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "recordedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PremiumEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PremiumEvent_amountCents_positive" CHECK ("amountCents" > 0),
    CONSTRAINT "PremiumEvent_period_month" CHECK ("period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);

CREATE INDEX "PremiumEvent_tenantId_idx" ON "PremiumEvent"("tenantId");
CREATE INDEX "PremiumEvent_tenantId_memberId_idx" ON "PremiumEvent"("tenantId", "memberId");
CREATE INDEX "PremiumEvent_tenantId_period_idx" ON "PremiumEvent"("tenantId", "period");

ALTER TABLE "PremiumEvent"
  ADD CONSTRAINT "PremiumEvent_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PremiumEvent"
  ADD CONSTRAINT "PremiumEvent_memberId_fkey"
  FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PremiumEvent"
  ADD CONSTRAINT "PremiumEvent_recordedByUserId_fkey"
  FOREIGN KEY ("recordedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('Dependant');
SELECT app_secure_tenant_table('PremiumEvent');
