-- Phase 1, seventh vertical slice: named Staff and Vehicle.
--
-- PLAN.md demo beat 04:00 is three funerals and two hearses. A free-text
-- note "Hearse 1" on two services is two strings that happen to match, and
-- a typo hides the clash until both families are at the gate. A foreign key
-- is the same vehicle, so the day list can flag it.
--
-- The second booking is allowed. Refusing it would take the clash off the
-- list the parlour is looking at. Capacity here is "this named person or
-- vehicle is already on another service that Johannesburg day", not a seat
-- count and not a shelf count.
--
-- One person and one vehicle per service. People who are not on the roster
-- (two extra ushers) stay in staffNotes. A funeral that needs two named
-- vehicles is a later join table; this slice is the double-booking the
-- Saturday list has to show.
--
-- Handwritten. New tenant tables go through app_secure_tenant_table so they
-- cannot ship without FORCE RLS and a RESTRICTIVE tenant policy. A table
-- added here without that call fails rls-structure.test.ts.

-- ---------------------------------------------------------------------------
-- Staff — a named person the parlour assigns to a service
-- ---------------------------------------------------------------------------
-- Not a login. User is who can sign in; this is who can be double-booked.
-- An usher with no password still has to show up once on Saturday's list.

CREATE TABLE "Staff" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Staff_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Staff_name_present" CHECK (length(btrim("name")) > 0)
);

-- Case-insensitive so "Hearse" and "hearse" cannot both be booked and look
-- like two people. Prisma cannot express this expression index; the DAL
-- checks first and this index is what a race cannot slip past.
CREATE UNIQUE INDEX "Staff_tenantId_name_key"
  ON "Staff" ("tenantId", lower(btrim("name")));

CREATE INDEX "Staff_tenantId_idx" ON "Staff"("tenantId");

ALTER TABLE "Staff"
  ADD CONSTRAINT "Staff_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('Staff');

-- ---------------------------------------------------------------------------
-- Vehicle — a named vehicle in the fleet
-- ---------------------------------------------------------------------------

CREATE TYPE "VehicleKind" AS ENUM ('HEARSE', 'FAMILY_CAR', 'VAN', 'OTHER');

CREATE TABLE "Vehicle" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "VehicleKind" NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Vehicle_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Vehicle_name_present" CHECK (length(btrim("name")) > 0)
);

CREATE UNIQUE INDEX "Vehicle_tenantId_name_key"
  ON "Vehicle" ("tenantId", lower(btrim("name")));

CREATE INDEX "Vehicle_tenantId_idx" ON "Vehicle"("tenantId");
CREATE INDEX "Vehicle_tenantId_kind_idx" ON "Vehicle"("tenantId", "kind");

ALTER TABLE "Vehicle"
  ADD CONSTRAINT "Vehicle_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('Vehicle');

-- ---------------------------------------------------------------------------
-- Name them on the service. Null means "not named"; notes still hold the
-- rest. ON DELETE RESTRICT: removing Hearse 1 must not silently erase the
-- Saturday it was booked on.
-- ---------------------------------------------------------------------------

ALTER TABLE "ServiceEvent" ADD COLUMN "staffId" UUID;
ALTER TABLE "ServiceEvent" ADD COLUMN "vehicleId" UUID;

ALTER TABLE "ServiceEvent"
  ADD CONSTRAINT "ServiceEvent_staffId_fkey"
  FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ServiceEvent"
  ADD CONSTRAINT "ServiceEvent_vehicleId_fkey"
  FOREIGN KEY ("vehicleId") REFERENCES "Vehicle"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "ServiceEvent_tenantId_staffId_idx" ON "ServiceEvent"("tenantId", "staffId");
CREATE INDEX "ServiceEvent_tenantId_vehicleId_idx" ON "ServiceEvent"("tenantId", "vehicleId");
