-- The parlour's own price, on the stock row staff look up.
-- Null means no price has been set. A case line that draws the item and
-- does not name its own price copies this one at the moment the line is
-- added. Later edits to the catalogue do not rewrite lines already saved.

ALTER TABLE "StockItem"
  ADD COLUMN "unitPriceCents" INTEGER;

ALTER TABLE "StockItem"
  ADD CONSTRAINT "StockItem_unitPriceCents_nonnegative"
  CHECK ("unitPriceCents" IS NULL OR "unitPriceCents" >= 0);
