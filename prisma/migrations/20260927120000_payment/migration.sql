-- Phase 1, fifth vertical slice: payment events on a case.
--
-- AGENTS.md records money as events and derives balances. A stored balance
-- can be edited into a story the events do not support, and a family dispute
-- then has nothing to stand on. We never hold the funds: method and
-- externalRef record what the parlour's own till or bank already received.
--
-- Premium due / paid / lapse belong to Phase 2 (the book). This table is
-- the funeral side only. Mortuary register and named Staff/Vehicle FKs stay
-- later on the spine.
--
-- Handwritten. New tenant tables go through app_secure_tenant_table so they
-- cannot ship without FORCE RLS and a RESTRICTIVE tenant policy. A table
-- added here without that call fails rls-structure.test.ts.

CREATE TYPE "PaymentKind" AS ENUM (
    'RECEIVED',
    'REFUNDED'
);

CREATE TYPE "PaymentMethod" AS ENUM (
    'CASH',
    'EFT',
    'CARD',
    'OTHER'
);

-- ---------------------------------------------------------------------------
-- Payment — one movement of money on a case, never a running balance
-- ---------------------------------------------------------------------------

CREATE TABLE "Payment" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "kind" "PaymentKind" NOT NULL,
    -- Always positive. Direction lives in kind. A negative amount would let
    -- one row pretend to be a balance adjustment, which is the failure this
    -- table exists to prevent.
    "amountCents" INTEGER NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    -- Reference on the parlour's own bank or till. Not a provider charge.
    "externalRef" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recordedByUserId" UUID,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Payment_amountCents_positive" CHECK ("amountCents" > 0)
);

CREATE INDEX "Payment_tenantId_idx" ON "Payment"("tenantId");
CREATE INDEX "Payment_tenantId_caseId_idx" ON "Payment"("tenantId", "caseId");
CREATE INDEX "Payment_tenantId_receivedAt_idx" ON "Payment"("tenantId", "receivedAt");
CREATE INDEX "Payment_tenantId_recordedByUserId_idx" ON "Payment"("tenantId", "recordedByUserId");

ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_recordedByUserId_fkey"
  FOREIGN KEY ("recordedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('Payment');
