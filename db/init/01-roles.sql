-- Database roles. Runs once, as superuser, when the container volume is first
-- created. Re-run it with `npm run db:reset`.
--
-- WHY TWO ROLES, AND WHY THIS IS THE MOST IMPORTANT FILE SO FAR
--
-- Row-level security has one famous way of appearing to work while doing
-- nothing at all: **a table's owner is exempt from its own policies.** The
-- default setup — one database user that both creates the tables and serves
-- the requests — is exactly that case. You enable RLS, write a policy, run a
-- test, and it passes because the policy was never consulted. The first time
-- it is consulted is in production, by which point the assumption is
-- load-bearing everywhere.
--
-- So the role that owns the schema and the role that serves requests are
-- different roles, and the application never has the first one's password.
--
--   app_migrator  owns the schema. Runs `prisma migrate`. CREATEDB because
--                 `migrate dev` builds a shadow database to diff against.
--                 Never appears in a request path.
--
--   app_user      what the application connects as. NOBYPASSRLS, not a
--                 superuser, and — critically — not the owner of any table.
--                 Holds no privilege it was not explicitly granted.
--
-- Migration 0002 adds FORCE ROW LEVEL SECURITY on top of this, so that even if
-- ownership is ever wrong the policies still apply. Belt and braces, because
-- the failure is silent and the blast radius is one family's records showing
-- up in another parlour's system.

-- Dev-only passwords, committed deliberately: this database listens on
-- localhost and holds fictional data only. Real credentials live in .env
-- (gitignored) and in the deploy platform's secret store.
CREATE ROLE app_migrator LOGIN PASSWORD 'devonly_not_a_secret'
  CREATEDB NOSUPERUSER NOCREATEROLE NOBYPASSRLS NOREPLICATION;

CREATE ROLE app_user LOGIN PASSWORD 'devonly_not_a_secret'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;

ALTER DATABASE funeral_suite OWNER TO app_migrator;

-- Nothing is available to PUBLIC. Every privilege below is deliberate.
REVOKE ALL ON DATABASE funeral_suite FROM PUBLIC;
GRANT CONNECT ON DATABASE funeral_suite TO app_migrator, app_user;

ALTER SCHEMA public OWNER TO app_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT ALL   ON SCHEMA public TO app_migrator;
GRANT USAGE ON SCHEMA public TO app_user;

-- DELIBERATELY ABSENT: ALTER DEFAULT PRIVILEGES.
--
-- It would be convenient — every future table automatically readable by
-- app_user, no permission errors. It is also how a table ships without a
-- policy: the code works, nobody hits an error, and the table is wide open
-- across tenants.
--
-- Instead, every table is granted explicitly in the migration that creates it,
-- on the line next to its RLS policy, so the two are written and reviewed
-- together. A table nobody granted is a table nobody can read — the right
-- failure. `rls-structure.test.ts` catches it at build time either way.

-- ---------------------------------------------------------------------------
-- Installing the pre-context login lookups
-- ---------------------------------------------------------------------------
--
-- FORCE ROW LEVEL SECURITY means even the table owner is subject to the
-- tenant policy. A SECURITY DEFINER function owned by app_migrator therefore
-- sees nothing when `app.tenant_id` is unset — the same as a forgotten GUC,
-- which is the right failure for ordinary queries and the wrong failure for
-- login. Login has to find a user *before* any tenant context exists.
--
-- The lookup must run as a role that actually bypasses RLS. In this database
-- that is only the superuser. We will not add BYPASSRLS to app_migrator or
-- app_user, and we will not write the tenant policy TO app_user: either of
-- those would let one role read two parlours at once. A function owned by
-- postgres, returning at most one row for one email or one token hash, is
-- the entire surface of that privilege. Widening it is the boundary failing
-- open.
--
-- Migrations connect as app_migrator and cannot CREATE FUNCTION as postgres,
-- so this helper — created here as the superuser, once — is how the auth
-- migration installs the two sanctioned lookups. It refuses any other
-- function name. It is not a general "run SQL as superuser".
--
-- Editing this file does nothing to an existing volume. `npm run db:reset`.

CREATE FUNCTION app_install_auth_lookup(p_sql text, p_comment text) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public
  AS $$
DECLARE
  created_name text;
BEGIN
  IF p_sql !~* '^\s*CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+app_lookup_(user_for_login|session_for_auth)\s*\(' THEN
    RAISE EXCEPTION
      'app_install_auth_lookup only installs app_lookup_user_for_login or app_lookup_session_for_auth';
  END IF;

  EXECUTE p_sql;

  created_name := CASE
    WHEN p_sql ~* 'app_lookup_user_for_login' THEN 'app_lookup_user_for_login'
    ELSE 'app_lookup_session_for_auth'
  END;

  -- CREATE FUNCTION grants EXECUTE to PUBLIC. Left like that, any role in
  -- the database could run the one function that is allowed to see past
  -- RLS. app_user is the only caller; nobody else.
  EXECUTE format('REVOKE ALL ON FUNCTION %I(text) FROM PUBLIC', created_name);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I(text) TO app_user', created_name);
  EXECUTE format('COMMENT ON FUNCTION %I(text) IS %L', created_name, p_comment);
END;
$$;

REVOKE ALL ON FUNCTION app_install_auth_lookup(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_install_auth_lookup(text, text) TO app_migrator;

COMMENT ON FUNCTION app_install_auth_lookup(text, text) IS
  'Superuser-owned installer for the two pre-context login lookups. Migrations cannot CREATE FUNCTION as postgres; this is the only way those lookups can actually see a row under FORCE RLS. Refuses any function name other than the two sanctioned ones.';
