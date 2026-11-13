-- The open collection run is an order people set, not a route a
-- service computes. routeOrder is that order. Null sorts last, so a new
-- job from a night call appears at the end until someone places it.
-- A driver may rewrite the order. Nothing here calls out to a router.

ALTER TABLE "CollectionJob"
  ADD COLUMN "routeOrder" INTEGER;

ALTER TABLE "CollectionJob"
  ADD CONSTRAINT "CollectionJob_routeOrder_positive"
  CHECK ("routeOrder" IS NULL OR "routeOrder" > 0);

CREATE INDEX "CollectionJob_tenantId_routeOrder_idx"
  ON "CollectionJob"("tenantId", "routeOrder");
