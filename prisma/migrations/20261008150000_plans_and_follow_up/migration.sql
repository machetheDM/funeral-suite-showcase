-- Customer app, milestone 3: the parlour's plans and what comes with them,
-- the parlour's own word for the main member, a member's claims on their
-- phone, and the office phoning members whose premiums are behind
-- (docs/PLAN.md §3-4).
--
-- WHAT THIS MAKES
--
--   Plan        a plan the parlour offers: a name, a tier, a listed monthly
--               premium, an optional cover amount and the benefit lines.
--               The parlour's own data. Nothing here decides who may join
--               which plan (AGENTS.md, refusal 4: no underwriting).
--   MemberCall  each time somebody at the office phoned a member about
--               their cover, and what came of it. Appended, never changed.
--
-- WHAT THE DATABASE DECIDES, WHATEVER THE APPLICATION SAYS
--
--   1. A plan's terms are frozen when it is saved. New terms are a new plan,
--      and the old one is retired, once. A member's benefits never change
--      under them, and the application may not delete a plan.
--   2. A member is put only on a plan the parlour still offers. A member
--      already on a plan that is then retired keeps it.
--   3. A call is logged only to the number the member gave, with their
--      permission to be phoned, which is its own permission and not the SMS
--      one (POPIA: holding a number is not permission to use it). A family
--      held for a bereavement or a stop is never logged as phoned.
--   4. "Asked not to be called", or a number that reached somebody else,
--      ends that permission in the same transaction that records it.
--   5. A member reads their own claims' status and dates on their phone,
--      and nothing else of a claim: not the basis a person wrote, not who
--      decided, not the parlour's clock, not the funeral case.
--
-- No roles-file change: nothing here is read before a parlour is known, so
-- there is no new lookup for the installer to allow.
--
-- Handwritten. New tables go through app_secure_tenant_table. Names longer
-- than Prisma's defaults would reach are spelled out, because Postgres cuts
-- names at 63 characters and two cut names can collide. Times are
-- TIMESTAMP(3) in UTC, as every table here keeps them, and the guards read
-- the clock through app_now_utc() (20261008090100).

-- ===========================================================================
-- 1. Enums
-- ===========================================================================

-- The parlour's own names for its plans, in the order they are listed. The
-- tier is a label the parlour chose, never a rule the software applies.
CREATE TYPE "PlanTier" AS ENUM ('BRONZE', 'SILVER', 'GOLD', 'PLATINUM');

-- What a parlour calls the person a policy is in the name of. A fixed list,
-- not free text: it is printed on papers a family keeps, and a word nobody
-- checked would be printed there too.
CREATE TYPE "MemberTerm" AS ENUM ('MEMBER', 'PRINCIPAL_MEMBER', 'MAIN_MEMBER', 'POLICY_HOLDER', 'POLICY_OWNER');

-- What came of a call. ASKED_NOT_TO_BE_CALLED ends the permission (rule 4).
CREATE TYPE "CallOutcome" AS ENUM ('REACHED', 'NO_ANSWER', 'WRONG_NUMBER', 'ASKED_NOT_TO_BE_CALLED');

-- ===========================================================================
-- 2. Plan
-- ===========================================================================

-- Members read every benefit line on their own phone, so each is one line
-- of something, and there are not so many that the card becomes a contract.
-- A CHECK cannot hold a subquery; a function can. IMMUTABLE because it reads
-- nothing but its argument. Limits match src/lib/plans.ts.
CREATE FUNCTION app_plan_benefits_shaped(p_benefits text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = public
  AS $fn$
    SELECT cardinality(p_benefits) <= 20
       AND NOT EXISTS (
         SELECT 1 FROM unnest(p_benefits) AS b(line)
          WHERE b.line IS NULL
             OR length(btrim(b.line)) = 0
             OR length(b.line) > 120
             OR b.line ~ '[\r\n]'
       )
  $fn$;

CREATE TABLE "Plan" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "tier" "PlanTier" NOT NULL,
    -- What the parlour lists for the plan. A member's own premium stays on
    -- Member.monthlyPremiumCents: choosing a plan at enrolment fills it in
    -- when it is left blank, and changing a member's plan later does not
    -- change what they pay.
    "monthlyPremiumCents" INTEGER NOT NULL,
    "coverAmountCents" INTEGER,
    "benefits" TEXT[] NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUserId" UUID,
    "retiredAt" TIMESTAMP(3),
    "retiredByUserId" UUID,

    CONSTRAINT "Plan_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Plan_name_shaped" CHECK (length(btrim("name")) BETWEEN 1 AND 60),
    CONSTRAINT "Plan_premium_positive" CHECK ("monthlyPremiumCents" > 0),
    CONSTRAINT "Plan_cover_amount_positive" CHECK ("coverAmountCents" IS NULL OR "coverAmountCents" > 0),
    CONSTRAINT "Plan_benefits_shaped" CHECK (app_plan_benefits_shaped("benefits")),
    -- Who retired it is said only of a plan that was retired.
    CONSTRAINT "Plan_retired_by_only_when_retired" CHECK ("retiredByUserId" IS NULL OR "retiredAt" IS NOT NULL)
);

-- The target of a member's key, which names the plan with the parlour: a
-- key on id alone is checked past row-level security and would accept
-- another parlour's plan.
CREATE UNIQUE INDEX "Plan_tenantId_id_key" ON "Plan"("tenantId", "id");
CREATE INDEX "Plan_tenantId_idx" ON "Plan"("tenantId");
-- Two plans on offer with one name is a member told "Gold" with nobody able
-- to say which Gold. A retired plan's name is free again, which is how new
-- terms keep their name.
CREATE UNIQUE INDEX "Plan_one_offered_per_name"
  ON "Plan"("tenantId", lower(btrim("name")))
  WHERE "retiredAt" IS NULL;

ALTER TABLE "Plan"
  ADD CONSTRAINT "Plan_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Plan"
  ADD CONSTRAINT "Plan_createdByUserId_fkey"
  FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Plan"
  ADD CONSTRAINT "Plan_retiredByUserId_fkey"
  FOREIGN KEY ("retiredByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rule 1. A member was told what their plan includes. If its terms could be
-- edited, a benefit could disappear from under a family between the month
-- they paid and the month they claimed, and the record would show only the
-- new words. So nothing about a plan changes except, once, that it is no
-- longer offered, and the database's clock says when. The owner (the
-- operator) is held to it too.
--
-- On INSERT too: a plan is offered when it is saved. One saved already
-- retired would put a retirement on the record that no clock stamped, and
-- the /plans history would say a plan stopped when nobody stopped it. Its
-- createdAt is left to the writer, because the demo seed, as the operator,
-- writes plans offered from before its first member joined, and this same
-- guard refuses to move createdAt afterwards; the application never sends
-- one, and the column's default is the database's clock.
CREATE FUNCTION app_plan_frozen() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."retiredAt" IS NOT NULL OR NEW."retiredByUserId" IS NOT NULL THEN
      RAISE EXCEPTION 'A plan is offered when it is saved, and retired later, once.'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
     OR NEW."name" IS DISTINCT FROM OLD."name"
     OR NEW."tier" IS DISTINCT FROM OLD."tier"
     OR NEW."monthlyPremiumCents" IS DISTINCT FROM OLD."monthlyPremiumCents"
     OR NEW."coverAmountCents" IS DISTINCT FROM OLD."coverAmountCents"
     OR NEW."benefits" IS DISTINCT FROM OLD."benefits"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."createdByUserId" IS DISTINCT FROM OLD."createdByUserId" THEN
    RAISE EXCEPTION 'A plan''s terms are never changed. New terms are a new plan.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."retiredAt" IS NOT NULL THEN
    IF NEW."retiredAt" IS DISTINCT FROM OLD."retiredAt"
       OR NEW."retiredByUserId" IS DISTINCT FROM OLD."retiredByUserId" THEN
      RAISE EXCEPTION 'A retired plan stays retired.'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- Not retired before. Either nothing changed, or it is being retired now,
  -- and never backdated.
  IF NEW."retiredAt" IS NOT NULL THEN
    NEW."retiredAt" := app_now_utc();
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "Plan_terms_are_frozen"
  BEFORE INSERT OR UPDATE ON "Plan"
  FOR EACH ROW EXECUTE FUNCTION app_plan_frozen();

SELECT app_secure_tenant_table('Plan');
-- A member on a retired plan still names it. Removing it would take their
-- benefits off the record; retiring is the only way a plan stops.
REVOKE DELETE ON "Plan" FROM app_user;

-- A plan is a fact about the parlour, not about a person, like its
-- letterhead: tenant_isolation alone scopes it. A member reads their own
-- plan's benefits, and the list of what the parlour offers.
GRANT SELECT ON "Plan" TO app_member;
CREATE POLICY member_read ON "Plan" AS PERMISSIVE FOR SELECT TO app_member
  USING (true);

REVOKE ALL ON FUNCTION app_plan_benefits_shaped(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_plan_benefits_shaped(text[]) TO app_user;

-- ===========================================================================
-- 3. Member: the plan they are on, and their permission to be phoned
-- ===========================================================================

ALTER TABLE "Member" ADD COLUMN "planId" UUID;
ALTER TABLE "Member"
  ADD CONSTRAINT "Member_tenantId_planId_fkey"
  FOREIGN KEY ("tenantId", "planId") REFERENCES "Plan"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "Member_tenantId_planId_idx" ON "Member"("tenantId", "planId");

-- Rule 2. Asked only when the plan is being chosen: a member already on a
-- plan that is later retired is not moved, and an UPDATE that leaves the
-- plan alone does not ask. A plan this parlour does not hold is the foreign
-- key's to refuse, with its own error.
--
-- FOR SHARE, because retiring takes the plan's row for update: without the
-- lock, a member put on a plan in the same moment it is retired would be
-- checked against the plan as it was, and land on one the parlour has
-- stopped offering. With it, one waits for the other.
CREATE FUNCTION app_member_plan_offered() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  retired timestamp(3);
BEGIN
  IF NEW."planId" IS NULL
     OR (TG_OP = 'UPDATE' AND NEW."planId" IS NOT DISTINCT FROM OLD."planId") THEN
    RETURN NEW;
  END IF;
  SELECT "retiredAt" INTO retired
    FROM "Plan"
   WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."planId"
     FOR SHARE;
  IF FOUND AND retired IS NOT NULL THEN
    RAISE EXCEPTION 'A member is put only on a plan the parlour still offers.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "Member_plan_still_offered"
  BEFORE INSERT OR UPDATE OF "planId" ON "Member"
  FOR EACH ROW EXECUTE FUNCTION app_member_plan_offered();

-- Rule 3, its first half. Phoning is its own permission, kept beside SMS
-- and WhatsApp, recorded with the same when and by whom
-- (messageConsentAt/By). The number is the one the member gave for their
-- cover, messagePhone, and no other.
ALTER TABLE "Member" ADD COLUMN "callConsent" BOOLEAN NOT NULL DEFAULT false;

-- Agreeing to be phoned on a number nobody wrote down is not consent to
-- anything, as it was not for messages (20261002120000).
ALTER TABLE "Member" DROP CONSTRAINT "Member_consent_needs_a_number";
ALTER TABLE "Member"
  ADD CONSTRAINT "Member_consent_needs_a_number"
  CHECK (("smsConsent" = false AND "whatsappConsent" = false AND "callConsent" = false) OR "messagePhone" IS NOT NULL);

-- ===========================================================================
-- 4. TenantBranding: what the parlour calls the main member
-- ===========================================================================
-- Used in headings and labels, not rewritten into every sentence. app_member
-- already reads this table (20261007120000).
ALTER TABLE "TenantBranding" ADD COLUMN "memberTerm" "MemberTerm" NOT NULL DEFAULT 'MEMBER';

-- ===========================================================================
-- 5. MemberCall
-- ===========================================================================
CREATE TABLE "MemberCall" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    -- Set by the database's own clock: a call is logged when it is made.
    "calledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "calledByUserId" UUID NOT NULL,
    "outcome" "CallOutcome" NOT NULL,
    -- What was said, in a line. Personal information about a family's
    -- money (docs/THREAT-MODEL.md), so it never goes into the audit trail.
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MemberCall_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MemberCall_note_bounded"
      CHECK ("note" IS NULL OR (length(btrim("note")) > 0 AND length("note") <= 200))
);

CREATE INDEX "MemberCall_tenantId_idx" ON "MemberCall"("tenantId");
CREATE INDEX "MemberCall_tenantId_memberId_calledAt_idx" ON "MemberCall"("tenantId", "memberId", "calledAt");

ALTER TABLE "MemberCall"
  ADD CONSTRAINT "MemberCall_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberCall"
  ADD CONSTRAINT "MemberCall_member_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MemberCall"
  ADD CONSTRAINT "MemberCall_calledByUserId_fkey"
  FOREIGN KEY ("calledByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rule 3, at the moment of writing. The follow-up page lists only members
-- who may be phoned, and this holds a slip in it, or a form left open
-- while somebody's consent changed, to the same rule.
--
-- The hold is app_message_hold_reason, the reminders' own, so the office's
-- follow-up list, the reminders and this guard cannot disagree about a
-- family (hold-parity.test.ts holds the SQL to the TypeScript). Its order
-- makes that sound: a stop and every bereavement reason come before
-- NOT_ON_COVER, so a held family is never answered "not on cover". Not on
-- cover is not somebody held for a person, so it refuses nothing here; the
-- follow-up list simply never shows such a member.
--
-- A member this parlour does not hold is left to the foreign key, which
-- refuses it with its own error.
--
-- The member's row is locked while it is asked, for the reason the plan
-- check locks the plan: without it, a call logged in the same moment
-- somebody records "do not phone", or a stop, is checked against the
-- member as they were, and the record says a family was phoned after they
-- said no. With it, one waits for the other. FOR NO KEY UPDATE and not FOR
-- SHARE, because the call may be "asked not to be called" and then updates
-- this same row: two of those at once, each holding a share and waiting to
-- update, would deadlock. A premium recorded meanwhile is not held up; its
-- key check takes a lock this one leaves alone.
CREATE FUNCTION app_member_call_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  m record;
  held text;
BEGIN
  SELECT "callConsent", "messagePhone" INTO m
    FROM "Member"
   WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."memberId"
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF NOT m."callConsent" OR m."messagePhone" IS NULL THEN
    RAISE EXCEPTION 'A call is logged only to a number the member agreed to be phoned on.'
      USING ERRCODE = 'check_violation';
  END IF;
  held := app_message_hold_reason(NEW."tenantId", NEW."memberId");
  IF held IS NOT NULL AND held <> 'NOT_ON_COVER' THEN
    RAISE EXCEPTION 'This family is held for a person. Nobody phones them about premiums now.'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."calledAt" := app_now_utc();
  NEW."createdAt" := NEW."calledAt";
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER "MemberCall_guard"
  BEFORE INSERT ON "MemberCall"
  FOR EACH ROW EXECUTE FUNCTION app_member_call_guard();

-- Rule 4. The member said it to the person on the phone, and that person
-- logs the call. Ending the permission here, in the same transaction, means
-- there is no moment, and no forgotten second step, in which the call is
-- recorded and the member is still listed to be phoned. Recorded as any
-- consent change is: now, by whoever logged it. SMS and WhatsApp consent
-- are left as they were; they are other permissions.
--
-- A wrong number ends it too. The member agreed to be phoned on that
-- number, and it reaches somebody else: left as it was, the member stays
-- listed to be phoned with the same number, and every redial tells a
-- stranger about another family's premiums. When the office takes the
-- right number, it records the permission again with it.
CREATE FUNCTION app_member_call_stop() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  UPDATE "Member"
     SET "callConsent" = false,
         "messageConsentAt" = app_now_utc(),
         "messageConsentByUserId" = NEW."calledByUserId"
   WHERE "tenantId" = NEW."tenantId" AND "id" = NEW."memberId";
  RETURN NULL;
END;
$fn$;

CREATE TRIGGER "MemberCall_ends_permission_to_phone"
  AFTER INSERT ON "MemberCall"
  FOR EACH ROW
  WHEN (NEW."outcome" IN ('ASKED_NOT_TO_BE_CALLED', 'WRONG_NUMBER'))
  EXECUTE FUNCTION app_member_call_stop();

SELECT app_secure_tenant_table('MemberCall');
-- Appended, never changed or removed by the application: "who phoned this
-- family, and when" has to have the same answer next month. An operator who
-- has to correct one says so in the incident record. app_member holds
-- nothing here: what was said on a call is the office's note.
REVOKE UPDATE, DELETE ON "MemberCall" FROM app_user;

-- ===========================================================================
-- 6. Claim: its status and dates, on the member's own phone
-- ===========================================================================
-- Rule 5. A column grant, not a table one, so a member's page cannot read
-- what it was not given even by asking for every column: SELECT * is
-- refused outright. The basis is a person's reasoning about a family,
-- written for the parlour and its underwriter; who decided is a staff
-- member's name; slaDueAt is the parlour's own clock; caseId is the funeral
-- file. A member hears the decision from the parlour, who can explain it.
--
-- The three statements app_secure_member_table makes, less its table-wide
-- grant: RESTRICTIVE and TO app_member, so it is AND-ed with
-- tenant_isolation for the member and never touches a staff query, and the
-- PERMISSIVE read without which it lets nothing through.
GRANT SELECT ("id", "tenantId", "memberId", "openedAt", "status", "decidedAt") ON "Claim" TO app_member;
CREATE POLICY member_isolation ON "Claim" AS RESTRICTIVE TO app_member
  USING ("memberId" = app_current_member())
  WITH CHECK ("memberId" = app_current_member());
CREATE POLICY member_read ON "Claim" AS PERMISSIVE FOR SELECT TO app_member
  USING (true);
