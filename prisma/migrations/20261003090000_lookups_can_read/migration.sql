-- Let the pre-context lookups read their tables on a host where the role
-- that owns them is not a superuser.
--
-- WHY THIS EXISTS
--
-- The four lookups (sign-in, session, certificate check, family page) are
-- owned by the role that created app_install_auth_lookup, because that role
-- is the one row-level security does not apply to. On the local database
-- that role is the superuser, and a superuser may read any table whether or
-- not anybody granted it. Every lookup worked, and nothing showed that it
-- was working by accident of privilege.
--
-- A hosted Postgres does not hand out a superuser. Its admin role can see
-- past row-level security, which is the half the lookups need, but it holds
-- nothing on a table app_migrator created. Simulated locally on 3 October
-- 2026 with such an owner, sign-in answered:
--
--     permission denied for table User
--
-- for every person in every parlour. Granting that owner SELECT on the
-- table was the whole fix, and nothing less was.
--
-- So the grant is made here, by the role that owns the tables, to whoever
-- owns the installer. It is SELECT only, on the four tables a lookup reads
-- and no other. Where the owner is a superuser the grant would change
-- nothing, so it is not made, and the local database stays as it was.
--
-- A LATER LOOKUP THAT READS ANOTHER TABLE calls app_let_lookups_read for
-- that table in the migration that installs it. `npm run check:database`
-- calls each lookup for a value nobody has, so a missing grant shows there
-- as a refusal rather than on a parlour's first sign-in.

CREATE FUNCTION app_let_lookups_read(p_table text) RETURNS void
  LANGUAGE plpgsql
  AS $$
DECLARE
  lookup_owner text;
  owner_is_superuser boolean;
BEGIN
  SELECT pg_get_userbyid(p.proowner), r.rolsuper
    INTO lookup_owner, owner_is_superuser
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_roles r ON r.oid = p.proowner
  WHERE n.nspname = 'public' AND p.proname = 'app_install_auth_lookup';

  IF lookup_owner IS NULL THEN
    RAISE EXCEPTION
      'app_install_auth_lookup is not installed. Run db/init/01-roles.sql (local) or db/hosted/01-roles.sql (hosted) as the database''s admin role first.';
  END IF;

  IF NOT owner_is_superuser THEN
    EXECUTE format('GRANT SELECT ON %I TO %I', p_table, lookup_owner);
  END IF;
END;
$$;

-- Only the role that owns the tables has any business calling this, and
-- nobody else could make the grant anyway.
REVOKE ALL ON FUNCTION app_let_lookups_read(text) FROM PUBLIC;

COMMENT ON FUNCTION app_let_lookups_read(text) IS
  'Grants SELECT on one table to the role that owns the pre-context lookups, when that role is not a superuser. A hosted Postgres has no superuser, and a lookup whose owner cannot read its table refuses every sign-in. Called by the migration that installs a lookup, once for each table that lookup reads.';

SELECT app_let_lookups_read('User');
SELECT app_let_lookups_read('Session');
SELECT app_let_lookups_read('Certificate');
SELECT app_let_lookups_read('TributePage');
