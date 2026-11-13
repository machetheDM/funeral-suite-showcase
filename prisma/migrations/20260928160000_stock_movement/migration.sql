-- Stock movements. quantityOnHand stays the figure the Saturday list
-- reads, and every change writes a row here in the same transaction.
-- Without the row, that figure can be typed over and nobody can say which
-- funeral took the last tent.
--
-- Quantity is always positive. Direction is the kind.

CREATE TYPE "StockMovementKind" AS ENUM (
    'OPENING',
    'RECEIVED',
    'ISSUED'
);

CREATE TABLE "StockMovement" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "stockItemId" UUID NOT NULL,
    "kind" "StockMovementKind" NOT NULL,
    "quantity" DECIMAL(10,1) NOT NULL,
    "caseLineId" UUID,
    "notes" TEXT,
    "recordedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockMovement_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "StockMovement_quantity_positive" CHECK ("quantity" > 0)
);

CREATE INDEX "StockMovement_tenantId_idx" ON "StockMovement"("tenantId");
CREATE INDEX "StockMovement_tenantId_stockItemId_idx" ON "StockMovement"("tenantId", "stockItemId");

ALTER TABLE "StockMovement"
  ADD CONSTRAINT "StockMovement_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StockMovement"
  ADD CONSTRAINT "StockMovement_stockItemId_fkey"
  FOREIGN KEY ("stockItemId") REFERENCES "StockItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StockMovement"
  ADD CONSTRAINT "StockMovement_caseLineId_fkey"
  FOREIGN KEY ("caseLineId") REFERENCES "CaseLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StockMovement"
  ADD CONSTRAINT "StockMovement_recordedByUserId_fkey"
  FOREIGN KEY ("recordedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('StockMovement');
