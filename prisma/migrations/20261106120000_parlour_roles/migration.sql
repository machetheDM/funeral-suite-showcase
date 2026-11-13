-- Roles the owner makes: a name, a sign-in level, and the parts of the
-- office it opens.
--
-- WHY
--
-- Owner, admin, staff and driver are sign-in levels, and coarse ones: a
-- staff sign-in opened every case, every member and every claim. An owner
-- shown the demo asked to set up "Receptionist" and "Mortuary attendant"
-- and choose what each sees. src/lib/roles.ts says what a role can and
-- cannot do; the short of it is that a role only narrows.
--
-- WHAT IS ENFORCED HERE, AND WHY HERE
--
--   1. ParlourRole is a tenant table like any other: FORCE RLS, the
--      restrictive tenant policy, and the demo reset's DEMO-only policies,
--      through app_secure_tenant_table.
--
--   2. A role sits on office staff or manager, never owner or driver. A
--      role that could be OWNER would be a way to promote somebody from a
--      settings screen.
--
--   3. Its areas are from the list in src/lib/roles.ts, at least one, none
--      repeated. A test reads this file and fails the build if the lists
--      part.
--
--   4. A person's role is one of their own parlour's: the foreign key is
--      composite, on (tenantId, id), so a role id from another parlour
--      names nothing.
--
--   5. A person with a role signs in at the role's level. The owner never
--      has a role. Checked on the person's row, and on the role's when its
--      level changes, so the page cannot leave the two disagreeing.
--
--   6. A role somebody holds cannot be deleted. Move them first.
--
-- Handwritten.

-- A CHECK cannot hold a subquery, so "no area twice" is a function.
CREATE FUNCTION app_text_array_distinct(p_values text[]) RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  AS $$ SELECT cardinality(p_values) = (SELECT count(DISTINCT v) FROM unnest(p_values) AS v) $$;

REVOKE ALL ON FUNCTION app_text_array_distinct(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_text_array_distinct(text[]) TO app_user, app_demo_reset;

CREATE TABLE "ParlourRole" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "level" "UserRole" NOT NULL,
  "areas" TEXT[] NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ParlourRole_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ParlourRole_name_written" CHECK (length(btrim("name")) BETWEEN 1 AND 60),
  CONSTRAINT "ParlourRole_level_office" CHECK ("level" IN ('STAFF', 'ADMIN')),
  CONSTRAINT "ParlourRole_areas_known" CHECK (
    cardinality("areas") >= 1
    AND "areas" <@ ARRAY['overview', 'intake', 'cases', 'cold_room', 'collections', 'book', 'claims', 'messages', 'stock_fleet', 'website']::text[]
    AND array_position("areas", NULL) IS NULL
    AND app_text_array_distinct("areas")
  )
);

CREATE INDEX "ParlourRole_tenantId_idx" ON "ParlourRole"("tenantId");
CREATE UNIQUE INDEX "ParlourRole_tenantId_id_key" ON "ParlourRole"("tenantId", "id");
-- "Receptionist" and "receptionist " are one role to the person choosing.
CREATE UNIQUE INDEX "ParlourRole_tenantId_name_key" ON "ParlourRole"("tenantId", lower(btrim("name")));

ALTER TABLE "ParlourRole"
  ADD CONSTRAINT "ParlourRole_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

SELECT app_secure_tenant_table('ParlourRole');

-- ---------------------------------------------------------------------------
-- The person's role
-- ---------------------------------------------------------------------------

ALTER TABLE "User" ADD COLUMN "parlourRoleId" UUID;
CREATE INDEX "User_tenantId_parlourRoleId_idx" ON "User"("tenantId", "parlourRoleId");

ALTER TABLE "User"
  ADD CONSTRAINT "User_tenantId_parlourRoleId_fkey"
  FOREIGN KEY ("tenantId", "parlourRoleId") REFERENCES "ParlourRole"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION app_user_role_matches_level() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  v_level "UserRole";
BEGIN
  IF NEW."parlourRoleId" IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW."role" = 'OWNER' THEN
    RAISE EXCEPTION 'The owner signs in as the owner, not with a role.' USING ERRCODE = 'check_violation';
  END IF;
  SELECT "level" INTO v_level FROM "ParlourRole" WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."parlourRoleId";
  IF NOT FOUND THEN
    -- Another parlour's role, or none. The composite foreign key would
    -- refuse it too; this says so first, in words.
    RAISE EXCEPTION 'That role is not one of this parlour''s.' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF v_level IS DISTINCT FROM NEW."role" THEN
    RAISE EXCEPTION 'A person with a role signs in at the role''s level.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "User_role_matches_level"
  BEFORE INSERT OR UPDATE OF "role", "parlourRoleId" ON "User"
  FOR EACH ROW EXECUTE FUNCTION app_user_role_matches_level();

-- When a role's level changes, everybody holding it moves with it, in the
-- same statement, so no person is left at the old level.
CREATE FUNCTION app_parlour_role_level_moves_people() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF NEW."level" IS DISTINCT FROM OLD."level" THEN
    UPDATE "User" SET "role" = NEW."level"
    WHERE "tenantId" = NEW."tenantId" AND "parlourRoleId" = NEW."id";
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "ParlourRole_level_moves_people"
  AFTER UPDATE OF "level" ON "ParlourRole"
  FOR EACH ROW EXECUTE FUNCTION app_parlour_role_level_moves_people();
