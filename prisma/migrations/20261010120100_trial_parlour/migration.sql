-- The trial parlour: a prospect's own parlour for a few weeks, with twenty
-- made-up account holders in ten scenarios and room for their staff to add
-- two of their own to each (the owner's ask of 10 October 2026). A trial is
-- never live. A parlour that signs is given a new, empty live parlour, and
-- nothing is carried over: real people would first need a POPIA operator
-- agreement, and nobody in a trial is real.
--
-- WHAT THIS MAKES
--
--   Tenant.trialEndsOn   the day a trial ends, set on a TRIAL parlour and on
--                        no other. Sign-in and new account holders are
--                        refused after it.
--   User.exampleOnly     the made-up office sign-in, "Office (DEMO)", that a
--                        trial's seeded receipts, calls and decisions are
--                        credited to, so a prospect's real owner's name sits
--                        only on what that person did. It never signs in.
--   TrialAccountHolder   which scenario a trial's account holder belongs to,
--                        and whether the trial script seeded them or the
--                        parlour's staff added them. Not a Member column:
--                        the member role reads all of Member, and a scenario
--                        label is standing wording a member must never see.
--
-- WHAT THE DATABASE DECIDES, WHATEVER THE APPLICATION SAYS
--
--   1. A trial stays a trial, and no parlour becomes one. Its name ends in
--      (TRIAL), its slug starts trial-, and it has an end date. A live
--      parlour's slug never starts trial-. LIVE and DEMO still flip freely,
--      as the tests that open a member app in a live fixture need.
--   2. Every rule that kept a DEMO parlour from going live now keeps any
--      parlour that is not LIVE from it: no live message mode, no live
--      message, and the member app open only in demonstration.
--   3. A trial's letterhead ends in (TRIAL), so no paper printed in a trial
--      passes for a real parlour's.
--   4. The made-up office sign-in has no password and is switched off, and
--      stays made up. No real sign-in becomes one.
--   5. A scenario belongs to a trial parlour only. Only the trial script
--      seeds; staff add at most two to each scenario, and say who added
--      them; none after the trial's end date. Two at once for the last place
--      let only one in. The application cannot move or remove a tag.
--   6. In a trial, every account holder belongs to a scenario, checked at
--      COMMIT. With the cap, a whole trial holds at most twenty seeded and
--      twenty staff-added people, so nobody can type a real book into one.
--      An account holder in a trial keeps the id they were added with, and
--      a transaction that adds one ends in the parlour it added them to, so
--      the check at COMMIT cannot be pointed at somebody else's tag or at
--      a parlour it cannot see.
--   7. In a trial, every person's name starts with DEMO and every phone
--      number is from 082 000 0000 to 082 000 9999: members, dependants, the
--      deceased, informants, anniversary contacts and referrals.
--   8. A trial publishes no public tribute page. Its people are made up.
--
-- WHAT IT DOES NOT DO
--
--   No change to standing, holds or app_message_hold_reason: a trial's
--   holders are read by the same rules as any parlour's, and the scenario
--   tag is an input to none of them.
--   No column on Member, for the reason TrialAccountHolder exists.
--   No trigger on Certificate, MemberStatement or Document. A paper issued
--   in a parlour that is not live carries the demonstration mark, which the
--   data layer sets in the same transaction it reads the kind in, and
--   /verify reads; a trigger on three tables every live parlour writes
--   would cost every live paper a read for a rule the letterhead already
--   holds (rule 3).
--   No backfill: row-level security hides other parlours' rows from a
--   migration, and no trial exists yet.
--
-- No roles-file change: nothing here is read before a parlour is known.
--
-- Handwritten. The new table goes through app_secure_tenant_table. Trigger
-- functions get no grants: a trigger runs its function whoever holds
-- EXECUTE, and they read as the invoker, under the invoker's row-level
-- security, as the plan and call guards do (20261008150000). app_user can
-- read its own Tenant and TrialAccountHolder rows, which is all they ask.

-- ===========================================================================
-- 1. Tenant: a trial says so, ends, and stays a trial
-- ===========================================================================

ALTER TABLE "Tenant" ADD COLUMN "trialEndsOn" DATE;
-- A trial without an end is a forgotten trial: live sign-ins to a parlour
-- nobody is watching. An end date on any other parlour would mean nothing,
-- and a reader would take it to mean something.
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_trial_has_an_end"
  CHECK (("kind" = 'TRIAL') = ("trialEndsOn" IS NOT NULL));
-- The name is on every screen and the slug in every sign-in. Both say trial.
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_trial_says_so"
  CHECK ("kind" <> 'TRIAL' OR ("name" LIKE '% (TRIAL)' AND "slug" LIKE 'trial-%'));
-- And nothing live is mistaken for one, by a person or by the trial script,
-- which reads the slug before it deletes a whole parlour.
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_live_slug_is_not_a_trial"
  CHECK ("kind" <> 'LIVE' OR "slug" NOT LIKE 'trial-%');

-- Rule 1. The DEMO kind is what lets a script wipe a whole parlour, and a
-- trial is wiped on its end date. A trial turned LIVE would be a parlour of
-- made-up people sending live messages, and one that could still be wiped
-- as a trial; a LIVE parlour turned TRIAL would be a real book that the
-- trial script deletes. So neither happens: a parlour that signs is given a
-- new LIVE parlour, and nothing is copied across.
--
-- LIVE and DEMO stay free to flip. Nine test files turn a live fixture into
-- a demonstration and back to open its member app, and the showcase was
-- never live.
CREATE FUNCTION app_tenant_trial_stays_a_trial() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
BEGIN
  IF NEW."kind" IS DISTINCT FROM OLD."kind" AND 'TRIAL' IN (OLD."kind", NEW."kind") THEN
    RAISE EXCEPTION 'A trial parlour stays a trial, and no parlour becomes one. A parlour that signs is given a new live parlour.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "Tenant_trial_stays_a_trial"
  BEFORE UPDATE OF "kind" ON "Tenant"
  FOR EACH ROW EXECUTE FUNCTION app_tenant_trial_stays_a_trial();

-- ===========================================================================
-- 2. The kind guards: any parlour that is not LIVE
-- ===========================================================================
--
-- Rule 2. Each body is exactly as it was, with one comparison changed from
-- "kind = 'DEMO'" to "kind <> 'LIVE'", so a trial inherits every guard the
-- showcase has. Written as "not live" rather than "DEMO or TRIAL": a fourth
-- kind added later is held back from live messages until somebody decides
-- otherwise, rather than let through because nobody listed it.
--
-- The RAISE texts still say "A DEMO parlour", because tests match them word
-- for word. They now cover any parlour that is not LIVE.
--
-- CREATE OR REPLACE keeps each function's owner and its grants: app_user
-- still runs app_member_app_open, and app_member and PUBLIC still cannot
-- (rls-structure.test.ts).

-- From 20261002120000.
CREATE OR REPLACE FUNCTION app_message_settings_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF NEW."mode" = 'LIVE' AND EXISTS (
    SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" <> 'LIVE'
  ) THEN
    RAISE EXCEPTION 'A DEMO parlour cannot send live messages. Its members are not real people.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

-- From 20261008090100, its latest body.
CREATE OR REPLACE FUNCTION app_member_message_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  stand_in_phone text;
  held text;
BEGIN
  IF NEW."channel" = 'APP' THEN
    IF NOT app_member_app_open(NEW."tenantId") THEN
      RAISE EXCEPTION 'The member app is closed for this parlour. Nothing is placed in it.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."status" <> 'HELD' THEN
      held := app_message_hold_reason(NEW."tenantId", NEW."memberId");
      IF held IS NOT NULL THEN
        RAISE EXCEPTION 'This family is held for a person (%). Nothing is placed in their app.', held
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."demonstration" THEN
    SELECT "phone" INTO stand_in_phone
      FROM "MessageStandIn"
     WHERE "id" = NEW."standInId" AND "tenantId" = NEW."tenantId";
    IF stand_in_phone IS NULL OR NEW."toPhone" IS DISTINCT FROM stand_in_phone THEN
      RAISE EXCEPTION 'A demonstration message goes to its stand-in and to nobody else.'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (
    SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" <> 'LIVE'
  ) THEN
    RAISE EXCEPTION 'A DEMO parlour holds no live messages. Its members are not real people.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

-- From 20261008090100. Names no new value, so it parses as it did.
CREATE OR REPLACE FUNCTION app_member_app_open(p_tenant uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = public
  AS $fn$
    SELECT EXISTS (
      SELECT 1
        FROM "Tenant" t
        JOIN "MessageSettings" s ON s."tenantId" = t."id"
       WHERE t."id" = p_tenant
         AND t."kind" <> 'LIVE'
         AND s."mode" = 'DEMONSTRATION'
    )
  $fn$;

-- ===========================================================================
-- 3. TenantBranding: a trial's letterhead says so
-- ===========================================================================
--
-- Rule 3. The letterhead is what prints on a certificate, a statement and a
-- quotation, and the prospect types their own parlour's name into it. A
-- certificate under a real parlour's letterhead, for a made-up member, is a
-- forgery tool however the page around it is marked. The data layer adds
-- " (TRIAL)" when it is missing; this refuses a letterhead that reached the
-- database without it, by any path.
CREATE FUNCTION app_trial_letterhead_says_so() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
BEGIN
  IF NEW."legalName" NOT LIKE '% (TRIAL)' AND EXISTS (
    SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" = 'TRIAL'
  ) THEN
    RAISE EXCEPTION 'A trial parlour''s letterhead ends in (TRIAL), so no paper printed in a trial passes for a real one.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "TenantBranding_trial_says_so"
  BEFORE INSERT OR UPDATE OF "legalName" ON "TenantBranding"
  FOR EACH ROW EXECUTE FUNCTION app_trial_letterhead_says_so();

-- ===========================================================================
-- 4. User: the made-up office sign-in
-- ===========================================================================
--
-- Rule 4. A trial's seeded history needs somebody to have recorded it, and
-- it must not be the prospect's own owner: "decided by" on a claim nobody
-- at that parlour decided is a false record with a real person's name on
-- it. So it is credited to "Office (DEMO)", a sign-in that exists only to
-- be named. Without these two rules the owner could give it a password and
-- switch it on from the Account page, and the made-up name would become a
-- way in that nobody at the parlour chose.
ALTER TABLE "User" ADD COLUMN "exampleOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD CONSTRAINT "User_example_cannot_sign_in"
  CHECK (NOT "exampleOnly" OR ("passwordHash" IS NULL AND "disabledAt" IS NOT NULL));

-- And it stays made up. A real colleague turned example would lose sign-in
-- and have their record credited to nobody; an example turned real would
-- slip past the CHECK above, which holds only while the flag is set.
CREATE FUNCTION app_user_example_stays_example() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
BEGIN
  IF NEW."exampleOnly" IS DISTINCT FROM OLD."exampleOnly" THEN
    RAISE EXCEPTION 'A made-up example sign-in stays one, and no sign-in becomes one.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "User_example_stays_example"
  BEFORE UPDATE OF "exampleOnly" ON "User"
  FOR EACH ROW EXECUTE FUNCTION app_user_example_stays_example();

-- ===========================================================================
-- 5. Enums
-- ===========================================================================

-- The ten scenarios, in the order the trial guide lists them. A fixed list,
-- not free text, for the reason MemberTerm is one (20261008150000): it is
-- shown to a parlour as a heading, and a word nobody checked would be shown
-- there too. src/lib/trial/scenarios.ts reads this line to keep its order.
CREATE TYPE "TrialScenario" AS ENUM ('PAID_UP','JOINED_THIS_MONTH','MISSED_MAY_PHONE','MISSED_MAY_NOT_PHONE',
  'BEHIND_EARLIER','OWN_COVER_CLAIM','ARRANGING_FUNERAL','AFTER_FUNERAL_OR_CLAIM','ASKED_TO_STOP','NOT_ON_COVER');
-- Who put the account holder there: the trial script, or the parlour's staff.
CREATE TYPE "TrialHolderOrigin" AS ENUM ('SEEDED','STAFF');

-- ===========================================================================
-- 6. TrialAccountHolder
-- ===========================================================================

CREATE TABLE "TrialAccountHolder" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "memberId" UUID NOT NULL,
  "scenario" "TrialScenario" NOT NULL,
  "origin" "TrialHolderOrigin" NOT NULL,
  -- Stamped by the guard with the database's clock, as MemberCall.calledAt
  -- is: the end-date rule reads it, so the writer does not choose it.
  "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "addedByUserId" UUID,
  CONSTRAINT "TrialAccountHolder_pkey" PRIMARY KEY ("id"),
  -- A staff holder names who added them; a seeded one names nobody, because
  -- nobody at the parlour did.
  CONSTRAINT "TrialAccountHolder_staff_say_who" CHECK (("origin" = 'STAFF') = ("addedByUserId" IS NOT NULL))
);
-- One scenario per account holder.
CREATE UNIQUE INDEX "TrialAccountHolder_tenantId_memberId_key" ON "TrialAccountHolder"("tenantId", "memberId");
CREATE INDEX "TrialAccountHolder_tenantId_idx" ON "TrialAccountHolder"("tenantId");
-- The cap counts by scenario on every add.
CREATE INDEX "TrialAccountHolder_tenantId_scenario_idx" ON "TrialAccountHolder"("tenantId", "scenario");
ALTER TABLE "TrialAccountHolder" ADD CONSTRAINT "TrialAccountHolder_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- The key names the member together with the parlour, as every key on a
-- member does since 20261007120000: a key on memberId alone is checked past
-- row-level security and would accept another parlour's member.
ALTER TABLE "TrialAccountHolder" ADD CONSTRAINT "TrialAccountHolder_tenantId_memberId_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TrialAccountHolder" ADD CONSTRAINT "TrialAccountHolder_addedByUserId_fkey"
  FOREIGN KEY ("addedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ===========================================================================
-- 7. The scenario guard
-- ===========================================================================
--
-- Rule 5, in the order it is asked.
--
-- The parlour is read under the caller's row-level security, so another
-- parlour's id finds nothing and is answered as not a trial.
--
-- "Only the trial script marks an account holder as seeded" reads
-- current_user, the first rule here to do so. A seeded holder is one the
-- trial guide presents as the parlour's starting example and counts apart
-- from the staff's two; if the application could write one, the staff cap
-- would be two plus as many as anybody liked to call seeded. The script
-- connects as app_migrator, and the application never does. On a hosted
-- pooler the login is app_migrator.<project>, and the role it becomes is
-- still app_migrator. A test pins both directions.
--
-- The advisory lock is the one MessageStandIn_at_most_five takes, for the
-- same reason: two staff adding the last place in a scenario at the same
-- moment would each count one and both be let in. A lock on the Tenant row
-- is not possible, because app_user holds only SELECT on Tenant.
CREATE FUNCTION app_trial_account_holder_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
DECLARE
  parlour record;
  taken integer;
BEGIN
  SELECT "kind", "trialEndsOn" INTO parlour
    FROM "Tenant"
   WHERE "id" = NEW."tenantId";
  IF parlour."kind" IS DISTINCT FROM 'TRIAL' THEN
    RAISE EXCEPTION 'A scenario belongs to a trial parlour only.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW."addedAt" := app_now_utc();
  END IF;
  IF NEW."origin" = 'SEEDED' AND current_user <> 'app_migrator' THEN
    RAISE EXCEPTION 'Only the trial script marks an account holder as seeded.'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The end date is a day in the parlour's own time. addedAt is UTC.
  IF NEW."origin" = 'STAFF' AND TG_OP = 'INSERT'
     AND ((NEW."addedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Johannesburg')::date > parlour."trialEndsOn" THEN
    RAISE EXCEPTION 'This trial has ended. It takes no new account holders.'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(
    'TrialAccountHolder:' || NEW."tenantId"::text || ':' || NEW."scenario"::text || ':' || NEW."origin"::text));
  SELECT count(*) INTO taken
    FROM "TrialAccountHolder"
   WHERE "tenantId" = NEW."tenantId"
     AND "scenario" = NEW."scenario"
     AND "origin" = NEW."origin"
     AND "id" <> NEW."id";
  IF taken >= 2 THEN
    IF NEW."origin" = 'STAFF' THEN
      RAISE EXCEPTION 'A trial parlour adds at most two account holders to each scenario.'
        USING ERRCODE = 'check_violation';
    END IF;
    RAISE EXCEPTION 'A trial parlour is seeded with two account holders in each scenario.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "TrialAccountHolder_guard"
  BEFORE INSERT OR UPDATE ON "TrialAccountHolder"
  FOR EACH ROW EXECUTE FUNCTION app_trial_account_holder_guard();

SELECT app_secure_tenant_table('TrialAccountHolder');
-- A tag is written once. Moving a holder to another scenario would free a
-- place under the cap and leave the guide describing a person as a case
-- they are not; removing one would leave a member in a trial with no
-- scenario. The operator's teardown removes them with the whole parlour.
REVOKE UPDATE, DELETE ON "TrialAccountHolder" FROM app_user;
-- No grant to app_member. no-other-grantees reports one if it ever appears.

-- ===========================================================================
-- 8. Every account holder in a trial belongs to a scenario
-- ===========================================================================
--
-- Rule 6. Without it the cap would bind only the trial guide's own form:
-- the book's ordinary enrolment, or any later path that adds a member,
-- would add people to a trial without limit, and a prospect could type a
-- real book into it with no operator agreement. A member and their tag are
-- written in one transaction, member first because the tag's key names the
-- member, so the question can only be asked when that transaction ends:
-- DEFERRABLE INITIALLY DEFERRED, checked at COMMIT.
--
-- Every live enrolment passes through it too, and it answers at once for a
-- parlour that is not a trial, at the cost of one read of the Tenant row by
-- its key. A mistake here would stop every parlour enrolling, so
-- trial-holders.test.ts enrols a live member through it, and
-- prove:hosted-setup enrols one on a fresh hosted-shaped database.
--
-- It reads the parlour under row-level security at COMMIT, which works
-- because set_config('app.tenant_id', ..., true) is local to the
-- transaction and Postgres fires deferred triggers before the transaction
-- ends. trial-holders.test.ts proves it: a trial member with no tag is
-- refused at COMMIT, which could not happen if the parlour were unreadable
-- by then.
--
-- But the setting is still the caller's to change between the INSERT and
-- COMMIT, and a trial the check cannot see would be answered as not a
-- trial: add a member in a trial, clear app.tenant_id or name another
-- parlour, commit, and nobody is asked for a tag. So the parlour named at
-- COMMIT must be the one the member was added to, or the commit is
-- refused, in every parlour, because a parlour the check cannot see is one
-- it cannot know is not a trial. No path in the application or the scripts
-- changes parlour inside a transaction; withTenant and every script set it
-- once, so a live enrolment is not touched by this.
--
-- And the row it is handed is the row as it was inserted: Postgres fetches
-- that version at COMMIT, whatever the transaction did to it since. Were a
-- trial member's id free to change, a member added untagged could be moved
-- to a new id and a tagged member moved onto the old one, its tag following
-- by the key's ON UPDATE CASCADE, which runs as the table's owner past the
-- REVOKE below; the check would find the tag and pass, every time.
-- Member_in_a_trial_keeps_its_id, after this trigger, closes that.
CREATE FUNCTION app_trial_member_has_scenario() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
BEGIN
  IF app_current_tenant() IS DISTINCT FROM NEW."tenantId" THEN
    RAISE EXCEPTION 'A transaction that adds an account holder ends in the parlour it added them to.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" = 'TRIAL'
  ) THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "TrialAccountHolder"
     WHERE "tenantId" = NEW."tenantId" AND "memberId" = NEW."id"
  ) THEN
    RAISE EXCEPTION 'In a trial parlour every account holder belongs to a scenario. Add them from the trial guide.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$fn$;

CREATE CONSTRAINT TRIGGER "Member_in_a_trial_has_a_scenario"
  AFTER INSERT ON "Member" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app_trial_member_has_scenario();

-- An account holder in a trial keeps the id they were added with, for the
-- reason given above: the check at COMMIT knows a member by that id, and a
-- tag follows a moved id. Refused at once, in the statement that tries it,
-- so nothing depends on what the transaction does afterwards. The parlour
-- is read as the row's own: row-level security lets an UPDATE reach only
-- the parlour named, so it is always readable here.
--
-- Only in a trial. Nothing in any parlour changes a member's id, but a
-- live parlour's rules are not this migration's to add to, and the trigger
-- costs a live parlour nothing: it fires only on an UPDATE that names the
-- id or the parlour, which no code writes.
CREATE FUNCTION app_trial_member_keeps_its_id() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
BEGIN
  IF NEW."id" IS NOT DISTINCT FROM OLD."id" AND NEW."tenantId" IS NOT DISTINCT FROM OLD."tenantId" THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Tenant" WHERE "id" IN (OLD."tenantId", NEW."tenantId") AND "kind" = 'TRIAL'
  ) THEN
    RAISE EXCEPTION 'An account holder in a trial parlour keeps the id they were added with, so no scenario can be moved onto somebody else.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "Member_in_a_trial_keeps_its_id"
  BEFORE UPDATE OF "id", "tenantId" ON "Member"
  FOR EACH ROW EXECUTE FUNCTION app_trial_member_keeps_its_id();

-- ===========================================================================
-- 9. The person marks
-- ===========================================================================
--
-- Rule 7. Every person in a trial is made up, and says so on every screen
-- and every paper: the name starts with DEMO. Every number comes from one
-- small block, so a real family's number cannot be typed into a trial and
-- a made-up one is plain to see as made up. Nothing in a parlour that is
-- not live dials or messages a member's number in any case (rule 2, and the
-- case page's number has no link to dial); the block is what stops a real
-- person's number being held at all. The data layer puts DEMO in front of a
-- typed name itself, so a demonstration is not slowed by it; this refuses
-- whatever reached the database without it.
--
-- One function for six tables. TG_ARGV[0] names the name column and
-- TG_ARGV[1], when given, the phone column, read through to_jsonb because
-- plpgsql cannot name a column from a variable. A null is left alone: an
-- optional referral, or a member with no number for messages.
--
-- The phone is compared with its spaces, brackets and dashes taken out, as
-- it was typed: an informant's number is stored as typed (082 000 0601).
CREATE FUNCTION app_trial_person_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
DECLARE
  person jsonb;
  person_name text;
  person_phone text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" = 'TRIAL'
  ) THEN
    RETURN NEW;
  END IF;
  person := to_jsonb(NEW);
  person_name := person ->> TG_ARGV[0];
  IF person_name IS NOT NULL AND NOT starts_with(person_name, 'DEMO ') THEN
    RAISE EXCEPTION 'In a trial parlour every person is made up, and the name starts with DEMO.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_NARGS > 1 THEN
    person_phone := person ->> TG_ARGV[1];
    IF person_phone IS NOT NULL
       AND regexp_replace(person_phone, '[\s()-]', '', 'g') !~ '^(\+27|27|0)82000[0-9]{4}$' THEN
      RAISE EXCEPTION 'In a trial parlour a phone number is a made-up one, from 082 000 0000 to 082 000 9999.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "Member_trial_marked"
  BEFORE INSERT OR UPDATE OF "fullName", "messagePhone" ON "Member"
  FOR EACH ROW EXECUTE FUNCTION app_trial_person_guard('fullName', 'messagePhone');
CREATE TRIGGER "Dependant_trial_marked"
  BEFORE INSERT OR UPDATE OF "fullName" ON "Dependant"
  FOR EACH ROW EXECUTE FUNCTION app_trial_person_guard('fullName');
CREATE TRIGGER "Deceased_trial_marked"
  BEFORE INSERT OR UPDATE OF "fullName" ON "Deceased"
  FOR EACH ROW EXECUTE FUNCTION app_trial_person_guard('fullName');
CREATE TRIGGER "Informant_trial_marked"
  BEFORE INSERT OR UPDATE OF "fullName", "phone" ON "Informant"
  FOR EACH ROW EXECUTE FUNCTION app_trial_person_guard('fullName', 'phone');
CREATE TRIGGER "AnniversaryOptIn_trial_marked"
  BEFORE INSERT OR UPDATE OF "fullName", "phone" ON "AnniversaryOptIn"
  FOR EACH ROW EXECUTE FUNCTION app_trial_person_guard('fullName', 'phone');
CREATE TRIGGER "CaseReview_trial_marked"
  BEFORE INSERT OR UPDATE OF "referralName", "referralPhone" ON "CaseReview"
  FOR EACH ROW EXECUTE FUNCTION app_trial_person_guard('referralName', 'referralPhone');

-- ===========================================================================
-- 10. TributePage: none in a trial
-- ===========================================================================
--
-- Rule 8. A tribute page is public: anybody with the link reads it, and a
-- search engine may find it. A page for a made-up death, under a real
-- prospect's name, is a public notice that never happened, and a trial's
-- tribute text is free text the DEMO mark does not reach.
CREATE FUNCTION app_trial_publishes_no_page() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
  AS $fn$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "Tenant" WHERE "id" = NEW."tenantId" AND "kind" = 'TRIAL'
  ) THEN
    RAISE EXCEPTION 'A trial parlour publishes no public page. Its people are made up.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "TributePage_not_in_a_trial"
  BEFORE INSERT ON "TributePage"
  FOR EACH ROW EXECUTE FUNCTION app_trial_publishes_no_page();
