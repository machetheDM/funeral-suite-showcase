-- Phase 1, third vertical slice: CaseLine and StockItem on the case file.
--
-- PLAN.md scope lists coffin/tent/catering/grave/transport and stock
-- (coffins, hardware, tents, chairs, fuel). A case without lines cannot
-- become a quotation; stock without a touchpoint on the case leaves
-- Saturday tent clashes invisible until two funerals claim the same set.
--
-- Named Staff / Vehicle FKs and a full StockMovement ledger stay later on
-- the spine. This slice records lines, inventory counts, and a decrement
-- when a line touches a stock item.
--
-- Handwritten. New tenant tables go through app_secure_tenant_table so they
-- cannot ship without FORCE RLS and a RESTRICTIVE tenant policy. A table
-- added here without that call fails rls-structure.test.ts.

CREATE TYPE "CaseLineKind" AS ENUM (
    'COFFIN',
    'TENT',
    'CATERING',
    'GRAVE',
    'TRANSPORT',
    'HARDWARE',
    'OTHER'
);

CREATE TABLE "StockItem" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "CaseLineKind" NOT NULL,
    "quantityOnHand" DECIMAL(10,1) NOT NULL,
    "unit" TEXT NOT NULL DEFAULT 'each',
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockItem_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "StockItem_tenantId_idx" ON "StockItem"("tenantId");
CREATE INDEX "StockItem_tenantId_kind_idx" ON "StockItem"("tenantId", "kind");

ALTER TABLE "StockItem"
  ADD CONSTRAINT "StockItem_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('StockItem');

CREATE TABLE "CaseLine" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "kind" "CaseLineKind" NOT NULL,
    "description" TEXT NOT NULL,
    "quantity" DECIMAL(10,1) NOT NULL,
    -- Optional until quotation branding. Cents avoid float drift when a
    -- quote later sums lines; without a place to put a price, the quote
    -- slice would invent money storage of its own.
    "unitPriceCents" INTEGER,
    "stockItemId" UUID,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CaseLine_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CaseLine_tenantId_idx" ON "CaseLine"("tenantId");
CREATE INDEX "CaseLine_tenantId_caseId_idx" ON "CaseLine"("tenantId", "caseId");
CREATE INDEX "CaseLine_tenantId_stockItemId_idx" ON "CaseLine"("tenantId", "stockItemId");

ALTER TABLE "CaseLine"
  ADD CONSTRAINT "CaseLine_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CaseLine"
  ADD CONSTRAINT "CaseLine_caseId_fkey"
  FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CaseLine"
  ADD CONSTRAINT "CaseLine_stockItemId_fkey"
  FOREIGN KEY ("stockItemId") REFERENCES "StockItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('CaseLine');
