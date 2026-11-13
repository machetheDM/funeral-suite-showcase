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

-- ---------------------------------------------------------------------------
-- The third role: a member, on their own phone
-- ---------------------------------------------------------------------------
--
--   app_member  what a member's own pages run as, for one transaction at a
--               time. NOLOGIN: nobody connects as it, so it has no password
--               and no connection string. app_user takes it with
--               SET LOCAL ROLE inside the transaction that reads a member's
--               cover, and is app_user again at COMMIT or ROLLBACK.
--
-- Its policies bind it to one member, not only one parlour (migration
-- 20261007120000_member_app). That is the point of a role rather than a
-- WHERE clause: a member page that forgets to filter still sees one person's
-- cover, and a member page that forgets to say whose sees nobody's.
--
-- INHERIT FALSE IS LOAD-BEARING. Postgres applies a policy written TO a role
-- to every role that has that role's privileges. With inheritance on,
-- app_user would have them, the member-only policies would bind staff too,
-- and every staff query of the book would come back empty: a staff request
-- sets no member. SET TRUE is what lets app_user switch into it.
CREATE ROLE app_member NOLOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
GRANT USAGE ON SCHEMA public TO app_member;
GRANT app_member TO app_user WITH INHERIT FALSE, SET TRUE;

-- ---------------------------------------------------------------------------
-- The fourth role: resetting the demo parlour from its own settings
-- ---------------------------------------------------------------------------
--
--   app_demo_reset  what the demo owner's "reset the demo" button runs as,
--                   for one transaction. NOLOGIN, like app_member: no
--                   password, no connection string. app_user takes it with
--                   SET LOCAL ROLE.
--
-- It may delete and rewrite every row of a parlour, which only the operator
-- could before, and its policies hold it to a parlour whose kind is DEMO
-- (migration 20261105090000_demo_reset). A LIVE or TRIAL parlour's rows are
-- invisible to it. INHERIT FALSE is load-bearing here too: inherited, its
-- DEMO-only policies would bind app_user, and every real parlour's pages
-- would come back empty.
CREATE ROLE app_demo_reset NOLOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
GRANT USAGE ON SCHEMA public TO app_demo_reset;
GRANT app_demo_reset TO app_user WITH INHERIT FALSE, SET TRUE;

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
-- so this helper — created here as the superuser, once — is how a
-- migration installs the sanctioned lookups. It refuses any other
-- function name. It is not a general "run SQL as superuser".
-- The third name is the certificate check: one token in, one frozen
-- snapshot out, for a person who has the paper and no account.
-- The fourth is the family tribute page: one token in, one frozen
-- wording out, for a person who has the link and no account.
-- The fifth is a parlour's own website: one host name in, that parlour's
-- published letterhead out, for anybody who typed its address. The sixth
-- is the rest of that website: the words the owner wrote for it, and the
-- plans it lists only if the owner chose to list them.
-- The last three are a member on their own phone: the one-time code the
-- office gave them, the phone it enrolled, and the sign-in on that phone.
-- Each takes one hash and returns ids and times, never a name or a PIN
-- hash: the PIN is checked after the parlour is known, under row-level
-- security like everything else.
--
-- Editing this file does nothing to an existing volume. `npm run db:reset`,
-- or run db/hosted/01-roles.sql against it as postgres, which may be run
-- again and replaces the installer and adds app_member in one pass.
--
-- Everything between the two "lookup installer" markers below is repeated,
-- character for character, in db/hosted/01-roles.sql: a hosted database
-- never runs this file, and the installer has to be the same one in both.
-- src/lib/db/hosted-setup.test.ts fails if the two copies differ.

-- >>> lookup installer
CREATE OR REPLACE FUNCTION app_install_auth_lookup(p_sql text, p_comment text) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public
  AS $$
DECLARE
  created_name text;
  other text;
  header text;
  tag text;
  rest text;
  close_at int;
  made int;
  shaped boolean;
BEGIN
  IF p_sql !~* '^\s*CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+app_lookup_(user_for_login|session_for_auth|certificate_for_verify|tribute_page|parlour_site|parlour_site_page|parlour_logo|member_access_code|member_device|member_session|trials_past_end)\s*\(' THEN
    RAISE EXCEPTION
      'app_install_auth_lookup only installs app_lookup_user_for_login, app_lookup_session_for_auth, app_lookup_certificate_for_verify, app_lookup_tribute_page, app_lookup_parlour_site, app_lookup_parlour_site_page, app_lookup_parlour_logo, app_lookup_member_access_code, app_lookup_member_device, app_lookup_member_session, or app_lookup_trials_past_end';
  END IF;

  -- The name is read from the statement itself, by the same pattern that
  -- just allowed it. It used to be guessed from whichever allowed name the
  -- text mentioned, with the last one as the fallback: a new name added to
  -- the pattern above but not to that list would have had its grants made
  -- on a different function, and kept EXECUTE for PUBLIC. Nothing is
  -- guessed now, and nothing unreadable is installed.
  created_name := lower(substring(p_sql from '(?i)^\s*CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(app_lookup_[a-z_]+)\s*\('));
  IF created_name IS NULL THEN
    RAISE EXCEPTION 'app_install_auth_lookup could not read the function name';
  END IF;

  -- One statement, and nothing in it but the function. The pattern above
  -- reads only how the text starts, and EXECUTE runs every statement it is
  -- given, as this function's owner: a lookup followed by "; ALTER ROLE
  -- app_migrator SUPERUSER" passed it, and the second statement ran as the
  -- admin. So the text is held to the shape every lookup has. A header with
  -- no statement break, string or comment in it, and an even count of
  -- double quotes, so the first dollar sign is not inside a name. The header
  -- ends AS, and a dollar-quoted body follows. After the body's closing tag,
  -- at most a semicolon. Whatever cannot be read that way is refused.
  -- What the body itself does is reviewed in the migration that carries it;
  -- what this refuses is anything that would run now.
  header := substring(p_sql from '^([^$]*)[$]');
  tag := substring(p_sql from '^[^$]*([$](?:[A-Za-z_][A-Za-z_0-9]*)?[$])');
  IF header IS NULL OR tag IS NULL
     OR header ~ '[;'']'
     OR position('--' in header) > 0
     OR position('/*' in header) > 0
     OR (length(header) - length(replace(header, '"', ''))) % 2 <> 0
     OR header !~* '\mAS\s*$'
  THEN
    RAISE EXCEPTION 'app_install_auth_lookup takes one CREATE FUNCTION with a dollar-quoted body, and nothing else';
  END IF;
  rest := substring(p_sql from length(header) + length(tag) + 1);
  close_at := position(tag in rest);
  IF close_at = 0 OR substring(rest from close_at + length(tag)) !~ '^\s*;?\s*$' THEN
    RAISE EXCEPTION 'app_install_auth_lookup takes one CREATE FUNCTION with a dollar-quoted body, and nothing else';
  END IF;

  EXECUTE p_sql;

  -- And what was made is the one function its name says: one text argument,
  -- written in SQL, stable, a security definer with its search_path pinned.
  -- The grants below are made on name(text), so a lookup of any other shape
  -- would keep the EXECUTE that CREATE FUNCTION gives PUBLIC, run past
  -- row-level security for anybody. Refusing here rolls it back.
  SELECT count(*),
         bool_and(p.pronargs = 1
                  AND p.proargtypes[0] = 'text'::regtype
                  AND l.lanname = 'sql'
                  AND p.provolatile = 's'
                  AND p.prosecdef
                  AND p.proconfig = ARRAY['search_path=public'])
    INTO made, shaped
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_language l ON l.oid = p.prolang
   WHERE n.nspname = 'public' AND p.proname = created_name;
  IF made <> 1 OR NOT shaped THEN
    RAISE EXCEPTION 'app_install_auth_lookup makes one %(text), in SQL, STABLE, SECURITY DEFINER, SET search_path = public, and no other shape', created_name;
  END IF;

  -- CREATE FUNCTION grants EXECUTE to PUBLIC. Left like that, any role in
  -- the database could run the one function that is allowed to see past
  -- RLS. app_user is the only caller; nobody else.
  EXECUTE format('REVOKE ALL ON FUNCTION %I(text) FROM PUBLIC', created_name);

  -- PUBLIC is not the only way in. A hosted Postgres can carry default
  -- privileges that hand every new function in this schema to the roles
  -- behind its own web API, and those roles answer to anybody on the
  -- internet who holds the project's public key. A lookup returns a
  -- password hash. So whoever else was given this function when it was
  -- created loses it here, by name. Locally the list is empty.
  FOR other IN
    SELECT r.rolname
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(p.proacl) AS a
    JOIN pg_roles r ON r.oid = a.grantee
    WHERE p.oid = format('public.%I(text)', created_name)::regprocedure
      AND a.privilege_type = 'EXECUTE'
      AND a.grantee <> p.proowner
      AND r.rolname <> 'app_user'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %I(text) FROM %I', created_name, other);
  END LOOP;

  EXECUTE format('GRANT EXECUTE ON FUNCTION %I(text) TO app_user', created_name);
  EXECUTE format('COMMENT ON FUNCTION %I(text) IS %L', created_name, p_comment);
END;
$$;

REVOKE ALL ON FUNCTION app_install_auth_lookup(text, text) FROM PUBLIC;

-- The same for the installer itself, and it matters more: it accepts the
-- body of a function that will run past row-level security. Anybody who can
-- call it can rewrite what sign-in does.
DO $$
DECLARE
  other text;
BEGIN
  FOR other IN
    SELECT r.rolname
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(p.proacl) AS a
    JOIN pg_roles r ON r.oid = a.grantee
    WHERE p.oid = 'public.app_install_auth_lookup(text, text)'::regprocedure
      AND a.privilege_type = 'EXECUTE'
      AND a.grantee <> p.proowner
      AND r.rolname <> 'app_migrator'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION app_install_auth_lookup(text, text) FROM %I', other);
  END LOOP;
END;
$$;

GRANT EXECUTE ON FUNCTION app_install_auth_lookup(text, text) TO app_migrator;

COMMENT ON FUNCTION app_install_auth_lookup(text, text) IS
  'Installer for the sanctioned pre-context lookups: login, session restore, certificate verify, the family tribute page, a parlour''s own website, and a member enrolling or signing in on their own phone. Owned by a role row-level security does not apply to, because migrations cannot create a function as that role and this is the only way those lookups can see a row under FORCE RLS. Refuses any other function name, any second statement, and any function not shaped like a lookup.';
-- <<< lookup installer
