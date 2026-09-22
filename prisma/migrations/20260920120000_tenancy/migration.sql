-- Tenant isolation: the boundary between one parlour's families and another's.
--
-- Handwritten. Prisma cannot express row-level security, so this file is not
-- generated and must not be regenerated. If a future `prisma migrate dev`
-- offers to reset the database, read what it is about to drop first.
--
-- ---------------------------------------------------------------------------
-- HOW THE BOUNDARY WORKS
-- ---------------------------------------------------------------------------
--
-- The application connects as app_user and sets one transaction-local setting,
-- `app.tenant_id`, at the start of every transaction. Every policy below reads
-- it. There is no WHERE clause in application code to forget, because the
-- database adds the condition itself.
--
-- Four properties make that actually true rather than nearly true:
--
--   1. ENABLE ROW LEVEL SECURITY      policies exist
--   2. FORCE ROW LEVEL SECURITY       they apply to the table's owner too, so
--                                     a future ownership mistake is not silent
--   3. app_user is NOBYPASSRLS        see db/init/01-roles.sql
--   4. the tenant policy is RESTRICTIVE
--
-- Point 4 is the one that is easy to miss. Postgres OR-s permissive policies
-- together and AND-s restrictive ones. A tenant boundary written as a
-- permissive policy can be widened later by anyone who adds a second
-- permissive policy — "let a group share members across branches" would do it,
-- and it would look entirely reasonable in review. Written as RESTRICTIVE, the
-- tenant condition survives every future policy, because it is AND-ed with all
-- of them. Nothing added later can escape it.
--
-- Restrictive policies only subtract, so each table also needs one permissive
-- policy to grant access at all. That is the `app_*` and `operator_*` policies
-- on each table; the interesting condition lives in the restrictive one.
--
-- ---------------------------------------------------------------------------
-- THE INVARIANT: EVERYBODY IS INSIDE EXACTLY ONE TENANT, INCLUDING US
-- ---------------------------------------------------------------------------
--
-- The restrictive policies below carry no TO clause, so they apply to every
-- role — app_user, app_migrator, and anything added later. There is no role in
-- this database that can read two parlours at once.
--
-- That includes provisioning. Creating a parlour means opening a context for
-- the id about to be inserted:
--
--   SELECT set_config('app.tenant_id', $1, true);
--   INSERT INTO "Tenant" ("id", …) VALUES ($1, …);
--
-- which looks odd for about ten seconds and then stops looking odd. The
-- alternative — writing the restrictive policy `TO app_user` so the operator
-- role is exempt — would make FORCE ROW LEVEL SECURITY decorative for the only
-- role that owns the tables, which is the entire failure this file exists to
-- prevent.
--
-- A genuine cross-tenant job (billing across parlours, a fleet-wide report)
-- does not exist yet and will not be smuggled in through the operator role
-- when it does. It gets its own role, its own audit, and its own argument.
--
-- ---------------------------------------------------------------------------
-- WHAT HAPPENS WHEN THE CONTEXT IS NOT SET
-- ---------------------------------------------------------------------------
--
-- `current_setting('app.tenant_id', true)` returns NULL when unset. NULL = NULL
-- is NULL, not true, so the row is not visible. A query that forgets to open a
-- tenant context returns nothing at all rather than everything — it fails
-- closed. `rls-isolation.test.ts` asserts exactly that, because a boundary that
-- fails open under a bug is not a boundary.

-- ---------------------------------------------------------------------------
-- The tenant context accessor
-- ---------------------------------------------------------------------------

CREATE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql
  STABLE
  AS $$
    SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
  $$;

COMMENT ON FUNCTION app_current_tenant() IS
  'The tenant of the current transaction, or NULL. Set via set_config(''app.tenant_id'', $1, true) — always parameterised, and always transaction-local so a pooled connection cannot carry it into the next request.';

-- Deliberately NOT security definer: it reads a setting, nothing more. A
-- malformed value raises rather than returning NULL, which is the safer of the
-- two failures.

-- ---------------------------------------------------------------------------
-- The helper that secures a tenant-scoped table
-- ---------------------------------------------------------------------------
--
-- Four statements that must all happen or none of them. Written once here so
-- that adding a table in Phase 1 or 2 is a single call that cannot be
-- half-done, rather than four lines somebody copies and truncates.
--
-- It is not a substitute for the structural test. `rls-structure.test.ts` reads
-- the catalogue directly and fails the build on any table that is not covered,
-- however it came to be that way.

CREATE FUNCTION app_secure_tenant_table(p_table text) RETURNS void
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', p_table);
  EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', p_table);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO app_user', p_table);

  -- The boundary. Restrictive, so it is AND-ed with every present and future
  -- policy on this table.
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON public.%I AS RESTRICTIVE'
    '  USING ("tenantId" = app_current_tenant())'
    '  WITH CHECK ("tenantId" = app_current_tenant())',
    p_table);

  -- The grants. Restrictive policies only subtract; without a permissive
  -- policy the table would be invisible to everyone, including the owner.
  -- Both of these are still AND-ed with tenant_isolation above.
  EXECUTE format(
    'CREATE POLICY app_access ON public.%I AS PERMISSIVE FOR ALL TO app_user'
    '  USING (true) WITH CHECK (true)',
    p_table);

  EXECUTE format(
    'CREATE POLICY operator_access ON public.%I AS PERMISSIVE FOR ALL TO app_migrator'
    '  USING (true) WITH CHECK (true)',
    p_table);
END;
$fn$;

REVOKE ALL ON FUNCTION app_secure_tenant_table(text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- The business tables
-- ---------------------------------------------------------------------------

SELECT app_secure_tenant_table('User');
SELECT app_secure_tenant_table('Member');
SELECT app_secure_tenant_table('Case');

-- ---------------------------------------------------------------------------
-- Tenant: readable, never writable from a request
-- ---------------------------------------------------------------------------
--
-- A parlour is provisioned by an operator running as app_migrator. There is no
-- reason a web request should ever create, rename or delete one, so app_user
-- gets SELECT and nothing else. Least privilege, and it costs nothing.

ALTER TABLE "Tenant" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Tenant" FORCE ROW LEVEL SECURITY;
GRANT SELECT ON "Tenant" TO app_user;

CREATE POLICY tenant_isolation ON "Tenant" AS RESTRICTIVE
  USING ("id" = app_current_tenant())
  WITH CHECK ("id" = app_current_tenant());

CREATE POLICY app_read ON "Tenant" AS PERMISSIVE FOR SELECT TO app_user
  USING (true);

-- Provisioning. Still inside one tenant context — see the invariant above.
CREATE POLICY operator_access ON "Tenant" AS PERMISSIVE FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- AuditLog: append-only, enforced twice
-- ---------------------------------------------------------------------------
--
-- "Who looked at this family's file" is only answerable if the answer cannot
-- be edited afterwards — including by us. Two independent barriers, because
-- one of them will eventually be loosened by accident:
--
--   the grant    app_user holds SELECT and INSERT. No UPDATE, no DELETE.
--   the policies there is no permissive policy giving app_user UPDATE or
--                DELETE, so even if someone later grants them, no row
--                qualifies.
--
-- The operator role is a narrower exception than on other tables, and
-- deliberately so:
--
--   SELECT, INSERT   yes — reading the trail, and backfilling during a restore
--   DELETE           yes — POPIA erasure and retention are real obligations,
--                    and they are a deliberate, logged operation run by a
--                    person, not something the application can do
--   UPDATE           no, for any role, ever. A trail that can be edited
--                    answers nothing. Correcting an entry means appending a
--                    correction, not rewriting history.
--
-- Note that the owner's table privileges are implicit, so for app_migrator
-- these policies are the only barrier. That is what FORCE buys.

ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AuditLog" FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON "AuditLog" TO app_user;

CREATE POLICY tenant_isolation ON "AuditLog" AS RESTRICTIVE
  USING ("tenantId" = app_current_tenant())
  WITH CHECK ("tenantId" = app_current_tenant());

CREATE POLICY app_read ON "AuditLog" AS PERMISSIVE FOR SELECT TO app_user
  USING (true);

CREATE POLICY app_append ON "AuditLog" AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (true);

CREATE POLICY operator_read ON "AuditLog" AS PERMISSIVE FOR SELECT TO app_migrator
  USING (true);

CREATE POLICY operator_append ON "AuditLog" AS PERMISSIVE FOR INSERT TO app_migrator
  WITH CHECK (true);

-- Erasure and retention. No matching UPDATE policy exists for any role.
CREATE POLICY operator_erase ON "AuditLog" AS PERMISSIVE FOR DELETE TO app_migrator
  USING (true);

-- ---------------------------------------------------------------------------
-- Not granted, on purpose
-- ---------------------------------------------------------------------------
--
-- `_prisma_migrations` is Prisma's own bookkeeping. app_user has no privilege
-- on it and it carries no tenantId, so it is the one table the structural test
-- exempts from the RLS requirement. The test also asserts app_user holds
-- nothing on it, so the exemption cannot quietly become a hole.
