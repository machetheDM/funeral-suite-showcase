-- Where the places a parlour collects from are, so the open collection run
-- can be given a proposed order (docs/PLAN.md §4, Phase 3: "collection
-- routing").
--
-- A place is placed once and kept. The hospital in Dennilton is collected
-- from every week; its coordinates do not change, and asking a lookup
-- service again each time would send the same words out of the building
-- for nothing. So a place is one row per parlour, keyed on the place as
-- written, tidied and lowercased (placeKey in src/lib/routing/places.ts).
--
-- A person places it: by pasting coordinates from a map or a WhatsApp
-- location (TYPED), or by pressing "Look it up" (LOOKED_UP), which keeps
-- what the service said it matched so a wrong match can be seen and
-- corrected. Placing it again is a correction of the same row; the trail
-- says who and how.
--
-- The proposal itself is worked out from these rows on the server and
-- never stored. The run's order stays CollectionJob.routeOrder, a
-- person's.

CREATE TYPE "PlaceSource" AS ENUM (
    'TYPED',
    'LOOKED_UP'
);

CREATE TABLE "KnownPlace" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "placeKey" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "latitude" DECIMAL(9,6) NOT NULL,
    "longitude" DECIMAL(9,6) NOT NULL,
    "source" "PlaceSource" NOT NULL,
    "matchedAs" TEXT,
    "setByUserId" UUID NOT NULL,
    "setAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KnownPlace_pkey" PRIMARY KEY ("id"),
    -- The key is the place tidied: no spaces at either end, none doubled,
    -- nothing in capitals. The application makes it; this keeps a key that
    -- would never be asked for out of the table.
    CONSTRAINT "KnownPlace_key_tidy" CHECK (
        "placeKey" = lower("placeKey")
        AND "placeKey" = btrim("placeKey")
        AND "placeKey" !~ '\s\s'
        AND length("placeKey") BETWEEN 1 AND 200
        AND length(btrim("name")) BETWEEN 1 AND 200
    ),
    -- Southern Africa, as SOUTHERN_AFRICA in places.ts. A point outside it
    -- is a mistyped number, most often latitude and longitude swapped.
    CONSTRAINT "KnownPlace_in_southern_africa" CHECK (
        "latitude" BETWEEN -35 AND -8 AND "longitude" BETWEEN 11 AND 41
    ),
    -- What the service matched is kept for a looked-up place, and only for one.
    CONSTRAINT "KnownPlace_matched_when_looked_up" CHECK (
        ("source" = 'LOOKED_UP' AND "matchedAs" IS NOT NULL AND length("matchedAs") <= 300)
        OR ("source" = 'TYPED' AND "matchedAs" IS NULL)
    )
);

CREATE UNIQUE INDEX "KnownPlace_tenantId_placeKey_key" ON "KnownPlace"("tenantId", "placeKey");
CREATE INDEX "KnownPlace_tenantId_idx" ON "KnownPlace"("tenantId");

ALTER TABLE "KnownPlace"
  ADD CONSTRAINT "KnownPlace_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "KnownPlace"
  ADD CONSTRAINT "KnownPlace_setByUserId_fkey"
  FOREIGN KEY ("setByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('KnownPlace');

-- A place is corrected, never removed: a collection that named it still
-- reads the same words.
REVOKE DELETE ON "KnownPlace" FROM app_user;
