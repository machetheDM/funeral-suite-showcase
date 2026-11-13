-- Resetting the demo parlour from the owner's settings, without a PowerShell
-- window and without the operator's password.
--
-- WHY A ROLE, AND NOT THE OPERATOR
--
-- Rebuilding the showcase deletes every row the demo parlour has, its audit
-- trail included, and writes it again with dates months in the past. Until
-- now only app_migrator could do that, so a reset was a command somebody ran
-- with that role's password in their window (prisma/seed-demo.ts). The owner
-- of the demo now presses a button instead, and that button runs inside a
-- request. The operator's connection never reaches a request path, so the
-- request needs a role of its own that can do exactly this and nothing more.
--
-- app_demo_reset is that role. app_user switches into it for one
-- transaction (SET LOCAL ROLE), as it does for app_member; it cannot sign in
-- and app_user does not inherit it. What it may touch is decided here, by
-- the database, not by the page that calls it:
--
--   1. Only a DEMO parlour. On every table, a RESTRICTIVE policy written TO
--      app_demo_reset asks that the parlour in context is DEMO, for reading
--      and for writing. A LIVE parlour's rows are invisible to it and cannot
--      be written by it, whatever the page asks; so is a TRIAL, which is a
--      prospect's own parlour with their own staff in it.
--   2. The parlour row itself only while it is DEMO, before and after: it
--      cannot turn a LIVE parlour into a DEMO one to empty it, nor make the
--      demo LIVE.
--   3. tenant_isolation still binds it, as it binds every role: one parlour
--      at a time, the one in context.
--
-- The guards that let the operator lay down history (a funeral closed months
-- ago, a stay already released, papers on a decided claim) let this role do
-- the same, which is only ever in a DEMO parlour by (1).
--
-- Handwritten. app_secure_tenant_table is replaced at the end so that every
-- table made from now on gets the same two policies and grant, and the
-- boundary check "demo-reset-only-demo" fails the build for one that does
-- not.

-- ---------------------------------------------------------------------------
-- Before anything: the roles file has been run again
-- ---------------------------------------------------------------------------
--
-- A migration cannot make a role: app_migrator may not. db/hosted/01-roles.sql
-- makes app_demo_reset, and has to be run again, as the database's admin
-- role, before this migration (docs/DEPLOY.md, step 2). Checked first, so a
-- database that missed that step stops before anything is made.
--
-- Prisma records a stopped attempt as failed. Nothing was made, so:
--   npx prisma migrate resolve --rolled-back 20261105090000_demo_reset
-- then migrate again.

DO $guard$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_demo_reset') THEN
    RAISE EXCEPTION
      'app_demo_reset does not exist. Run db/hosted/01-roles.sql as the database''s admin role (on a local Docker volume, as postgres), then npx prisma migrate resolve --rolled-back 20261105090000_demo_reset, then migrate again.';
  END IF;
END
$guard$;

-- ---------------------------------------------------------------------------
-- Is the parlour in context the demo?
-- ---------------------------------------------------------------------------
--
-- Read as the caller, not as a definer: app_demo_reset can read only DEMO
-- parlour rows anyway (below), so a definer would add power and no answer.

CREATE FUNCTION app_current_tenant_is_demo() RETURNS boolean
  LANGUAGE sql
  STABLE
  AS $$
    SELECT EXISTS (
      SELECT 1 FROM "Tenant" WHERE "id" = app_current_tenant() AND "kind" = 'DEMO'
    )
  $$;

COMMENT ON FUNCTION app_current_tenant_is_demo() IS
  'Whether the parlour in context is DEMO. The boundary of app_demo_reset: every one of its policies asks it.';

REVOKE ALL ON FUNCTION app_current_tenant_is_demo() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_current_tenant_is_demo() TO app_demo_reset;

-- ---------------------------------------------------------------------------
-- The parlour row
-- ---------------------------------------------------------------------------

GRANT SELECT, INSERT, UPDATE, DELETE ON "Tenant" TO app_demo_reset;

CREATE POLICY demo_reset_only_demo ON "Tenant" AS RESTRICTIVE FOR ALL TO app_demo_reset
  USING ("kind" = 'DEMO')
  WITH CHECK ("kind" = 'DEMO');

CREATE POLICY demo_reset_access ON "Tenant" AS PERMISSIVE FOR ALL TO app_demo_reset
  USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Every table a parlour has rows in
-- ---------------------------------------------------------------------------

CREATE FUNCTION app_secure_demo_reset(p_table text) RETURNS void
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO app_demo_reset', p_table);
  -- Restrictive, so no permissive policy added later can widen it past the
  -- demo; TO app_demo_reset, so it never narrows anybody else's query.
  EXECUTE format(
    'CREATE POLICY demo_reset_only_demo ON public.%I AS RESTRICTIVE FOR ALL TO app_demo_reset'
    '  USING (app_current_tenant_is_demo())'
    '  WITH CHECK (app_current_tenant_is_demo())',
    p_table);
  EXECUTE format(
    'CREATE POLICY demo_reset_access ON public.%I AS PERMISSIVE FOR ALL TO app_demo_reset'
    '  USING (true) WITH CHECK (true)',
    p_table);
END;
$fn$;

REVOKE ALL ON FUNCTION app_secure_demo_reset(text) FROM PUBLIC;

DO $tables$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenantId' AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND c.relname NOT IN ('_prisma_migrations', 'AuditLog')
    ORDER BY c.relname
  LOOP
    PERFORM app_secure_demo_reset(t);
  END LOOP;
END
$tables$;

-- The audit trail is never changed, by any role (rls-structure.test.ts). A
-- reset reads it, appends to it and erases the demo's whole trail with the
-- demo, so this role may do those three, and no policy here permits an
-- UPDATE. The erasing stays the operator's everywhere but the demo.
GRANT SELECT, INSERT, DELETE ON "AuditLog" TO app_demo_reset;

CREATE POLICY demo_reset_only_demo ON "AuditLog" AS RESTRICTIVE FOR ALL TO app_demo_reset
  USING (app_current_tenant_is_demo())
  WITH CHECK (app_current_tenant_is_demo());

CREATE POLICY demo_reset_read ON "AuditLog" AS PERMISSIVE FOR SELECT TO app_demo_reset USING (true);
CREATE POLICY demo_reset_append ON "AuditLog" AS PERMISSIVE FOR INSERT TO app_demo_reset WITH CHECK (true);
CREATE POLICY demo_reset_erase ON "AuditLog" AS PERMISSIVE FOR DELETE TO app_demo_reset USING (true);

-- ---------------------------------------------------------------------------
-- The functions the tables' own rules call
-- ---------------------------------------------------------------------------
--
-- A check constraint or a trigger calls functions as the writer, and a
-- reset writes every table. So the role may run what app_user may run,
-- less the sign-in lookups and their installer, which it never needs and
-- check:database says it must not hold. A function added later and granted
-- to app_user alone makes a reset stop with "permission denied for
-- function", which the demo reset test (src/lib/demo/reset.test.ts) finds.

DO $functions$
DECLARE
  f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND has_function_privilege('app_user', p.oid, 'EXECUTE')
      AND p.proname NOT LIKE 'app\_lookup\_%'
      AND p.proname <> 'app_install_auth_lookup'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO app_demo_reset', f.signature);
  END LOOP;
END
$functions$;

-- Every table made from now on gets them too, in the same call that gives it
-- its tenant boundary. The body above is the 20 September one, unchanged,
-- with the last line added.
CREATE OR REPLACE FUNCTION app_secure_tenant_table(p_table text) RETURNS void
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', p_table);
  EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', p_table);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO app_user', p_table);

  EXECUTE format(
    'CREATE POLICY tenant_isolation ON public.%I AS RESTRICTIVE'
    '  USING ("tenantId" = app_current_tenant())'
    '  WITH CHECK ("tenantId" = app_current_tenant())',
    p_table);

  EXECUTE format(
    'CREATE POLICY app_access ON public.%I AS PERMISSIVE FOR ALL TO app_user'
    '  USING (true) WITH CHECK (true)',
    p_table);

  EXECUTE format(
    'CREATE POLICY operator_access ON public.%I AS PERMISSIVE FOR ALL TO app_migrator'
    '  USING (true) WITH CHECK (true)',
    p_table);

  PERFORM app_secure_demo_reset(p_table);
END;
$fn$;

REVOKE ALL ON FUNCTION app_secure_tenant_table(text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- The guards that let the operator lay down history
-- ---------------------------------------------------------------------------
--
-- Each of these asks current_user whether the writer is app_migrator. They
-- are rewritten from their definitions as they stand, so a later change to
-- any of them is kept; each must change in exactly the places expected, or
-- this stops rather than leave a guard half-rewritten.

DO $guards$
DECLARE
  g record;
  def text;
  rewritten text;
  before_count int;
  after_count int;
BEGIN
  FOR g IN
    SELECT * FROM (VALUES
      ('app_case_still_open', 1),
      ('app_member_premium_guard', 1),
      ('app_claim_paper_while_open', 1),
      ('app_collection_event_arrives', 1),
      ('app_mortuary_stay_guard', 1)
    ) AS v(name, expected)
  LOOP
    SELECT pg_get_functiondef(p.oid) INTO def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = g.name;
    IF def IS NULL THEN
      RAISE EXCEPTION 'demo reset: % does not exist', g.name;
    END IF;

    before_count := (length(def) - length(replace(def, '''app_migrator''', ''))) / length('''app_migrator''');
    IF before_count <> g.expected THEN
      RAISE EXCEPTION 'demo reset: % names app_migrator % times, expected %', g.name, before_count, g.expected;
    END IF;

    rewritten := replace(def, 'current_user <> ''app_migrator''', 'current_user NOT IN (''app_migrator'', ''app_demo_reset'')');
    rewritten := replace(rewritten, 'current_user = ''app_migrator''', 'current_user IN (''app_migrator'', ''app_demo_reset'')');

    after_count := (length(rewritten) - length(replace(rewritten, '''app_demo_reset''', ''))) / length('''app_demo_reset''');
    IF after_count <> g.expected THEN
      RAISE EXCEPTION 'demo reset: % was not rewritten as expected', g.name;
    END IF;

    EXECUTE rewritten;
  END LOOP;
END
$guards$;
