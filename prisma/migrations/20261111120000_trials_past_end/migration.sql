-- Which trials are past their end date, asked without a parlour's context.
--
-- WHY THIS EXISTS
--
-- A trial promises the prospect that it is deleted the day after its end
-- date (docs/DEPLOY.md §4). Nothing deletes one by itself, on purpose: `end`
-- deletes everything in a parlour, so it is a person's act, previewed first
-- (scripts/trial.ts). But that left the promise kept only by somebody
-- remembering. Sign-in is refused after the end date and a trial past it is
-- otherwise silent: the only way to see one was `trial.ts check`, run from
-- the operator's PC with the migrator's password.
--
-- This lookup lets the app_user role ask one question across parlours,
-- which row-level security otherwise never allows: which trials have
-- ended? A scheduled GitHub job (.github/workflows/trials-past-end.yml)
-- asks it daily with the app_user string GitHub already holds, and fails,
-- which emails the repository's owner, while any trial is past its end
-- date and not yet ended. It deletes nothing.
--
-- WHAT IT ANSWERS, AND WHAT IT DOES NOT
--
--   Each TRIAL parlour whose end date is before today in Johannesburg: its
--   id (which `trial.ts end --tenant` takes) and its end date. No name, no
--   slug, no count of anything inside it. A trial still running, a demo and
--   a live parlour are never in the answer.
--
--   "Today" is the database's own clock, as TrialAccountHolder_guard reads
--   it. The installer makes every lookup take one text argument; this one
--   ignores it, so no caller can ask about a day of its choosing and list
--   trials that have not ended.
--
-- Installed through app_install_auth_lookup, like every other lookup, so
-- EXECUTE is app_user's alone. A database whose installer predates this
-- migration stops here before anything is made, as the logo's did.
--
--   Prisma records a stopped attempt as failed. Nothing was made, so:
--     npx prisma migrate resolve --rolled-back 20261111120000_trials_past_end
--   then migrate again.
--
-- Handwritten.

DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'app_install_auth_lookup'
      AND pg_get_functiondef(p.oid) LIKE '%trials_past_end%'
  ) THEN
    RAISE EXCEPTION
      'app_install_auth_lookup does not allow app_lookup_trials_past_end yet. Run db/hosted/01-roles.sql as the database''s admin role (on a local Docker volume, db/init/01-roles.sql as postgres), then npx prisma migrate resolve --rolled-back 20261111120000_trials_past_end, then migrate again.';
  END IF;
END;
$guard$;

SELECT app_install_auth_lookup(
$lookup$
CREATE FUNCTION app_lookup_trials_past_end(p_ignored text)
  RETURNS TABLE (
    id uuid,
    "endsOn" date
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public
  AS $fn$
    SELECT t.id, t."trialEndsOn"
    FROM "Tenant" t
    WHERE t.kind = 'TRIAL'
      AND t."trialEndsOn" < (now() AT TIME ZONE 'Africa/Johannesburg')::date
    ORDER BY t."trialEndsOn", t.id
  $fn$
$lookup$,
  'Which trial parlours are past their end date: id and end date only, no name, by the database''s own clock in Johannesburg. Its argument is ignored. For the daily reminder that a trial is due to be ended (scripts/trials-past-end.ts); it deletes nothing. Widening it to name a parlour or answer for a live one is the boundary failing open.'
);

SELECT app_let_lookups_read('Tenant');
