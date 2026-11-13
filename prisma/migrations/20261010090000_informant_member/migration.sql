-- A member arranging a funeral is held as if the funeral were on their own
-- cover, once a person in the office says the informant is that member
-- (docs/PLAN.md §4, the owner's decision of 10 October 2026).
--
-- WHAT THIS MAKES
--
--   Informant.memberId   the member the informant is, as a person in the
--                        office linked them on the case file by typing the
--                        membership number. NULL until somebody does.
--
-- WHAT THE DATABASE DECIDES, WHATEVER THE APPLICATION SAYS
--
--   1. The link names a member of the case's own parlour. The key names the
--      member together with the parlour, as every key on a member does
--      since 20261007120000: a key on memberId alone is checked past
--      row-level security and would accept another parlour's member.
--   2. A member linked as the informant on a funeral case is held for a
--      person while the case is not closed (CASE_OPEN) and for the hold
--      days after it was opened (RECENT_CASE), exactly as a case on their
--      own cover holds them. Everything that asks app_message_hold_reason
--      holds them with it: no receipt placed in their app, no phone woken,
--      and no call logged to them about premiums.
--
-- WHAT IT DOES NOT DO
--
-- Nothing here matches an informant to a member. Not by name, not by phone:
-- an informant's number on a case file is a different permission and is
-- never read for this (docs/PLAN.md §4), and a guess that is wrong holds
-- one family and phones another in its bereavement week. A person types
-- the number, the case file shows whom it named, and a wrong link is
-- visible and can be taken off. Only the link is stored: nothing of the
-- member is copied onto the informant, or of the informant onto the member.
--
-- No roles-file change: nothing here is read before a parlour is known.
-- Informant already sits behind the forced, restrictive tenant policy
-- (20260924140000), and app_member holds nothing on it.
--
-- Handwritten.

-- ===========================================================================
-- 1. Informant: the member, when a person says who it is
-- ===========================================================================

ALTER TABLE "Informant" ADD COLUMN "memberId" UUID;
ALTER TABLE "Informant"
  ADD CONSTRAINT "Informant_tenantId_memberId_fkey"
  FOREIGN KEY ("tenantId", "memberId") REFERENCES "Member"("tenantId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
-- The hold asks "which cases is this member the informant on" for every
-- member on the reminder list and the follow-up list. Without the index
-- that is a scan of every informant the parlour ever recorded, per member.
CREATE INDEX "Informant_tenantId_memberId_idx" ON "Informant"("tenantId", "memberId");

-- ===========================================================================
-- 2. The hold, with the funerals a member is arranging
-- ===========================================================================
--
-- The same signature, the same order and the same answers as 20261008090100,
-- with one more way a case is the family's: its informant was linked to the
-- member. The stop still comes first and "not on cover" still comes last,
-- so a held family is never answered NOT_ON_COVER, which the call guard
-- (20261008150000) reads as not held.
--
-- Why. Until now a family was held only through a case on the member's own
-- cover, or a claim's. A member who phoned in a sibling's death, on a
-- funeral under the sibling's cover, was not held: the follow-up list put
-- them under To phone, the call guard accepted a call about their premium
-- that same week, a receipt was placed in their app and their phone woken,
-- and the member app offered them the parlour's plans. Linking the case
-- itself to their cover would have held them, but it says the funeral is
-- paid from their policy, which is not true, and a claim would follow the
-- wrong cover.
--
-- src/lib/member-messages.ts (familyHold, appHoldReason) asks the same
-- questions in the same order, from rows every loader reads through
-- src/lib/db/family-cases.ts, and hold-parity.test.ts holds the two to each
-- other family by family, an informant-linked family among them.
--
-- CREATE OR REPLACE keeps the function's owner and its grants: app_user
-- still runs it, and app_member and PUBLIC still cannot
-- (rls-structure.test.ts). It reads Informant as the caller, under the
-- caller's row-level security, as it reads Case and Claim.
CREATE OR REPLACE FUNCTION app_message_hold_reason(p_tenant uuid, p_member uuid) RETURNS text
  LANGUAGE plpgsql STABLE
  SET search_path = public
  AS $fn$
DECLARE
  m record;
  since timestamp(3);
BEGIN
  SELECT "messagesStoppedAt", "monthlyPremiumCents" INTO m
    FROM "Member"
   WHERE "tenantId" = p_tenant AND "id" = p_member;
  IF NOT FOUND THEN
    RETURN 'NO_MEMBER';
  END IF;
  IF m."messagesStoppedAt" IS NOT NULL THEN
    RETURN 'STOPPED';
  END IF;
  since := app_now_utc() - make_interval(days => COALESCE(
    (SELECT "holdDaysAfterClaim" FROM "MessageSettings" WHERE "tenantId" = p_tenant), 30));
  -- The family's funeral cases: on the member's cover, named by one of
  -- their claims, or one they are arranging as the informant.
  IF EXISTS (
    SELECT 1 FROM "Case" c
     WHERE c."tenantId" = p_tenant
       AND c."status" <> 'CLOSED'
       AND (c."memberId" = p_member
            OR c."id" IN (
              SELECT cl."caseId" FROM "Claim" cl
               WHERE cl."tenantId" = p_tenant AND cl."memberId" = p_member AND cl."caseId" IS NOT NULL)
            OR c."id" IN (
              SELECT i."caseId" FROM "Informant" i
               WHERE i."tenantId" = p_tenant AND i."memberId" = p_member))
  ) THEN
    RETURN 'CASE_OPEN';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Claim"
     WHERE "tenantId" = p_tenant AND "memberId" = p_member AND "status" = 'OPEN'
  ) THEN
    RETURN 'CLAIM_OPEN';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Case" c
     WHERE c."tenantId" = p_tenant
       AND c."openedAt" >= since
       AND (c."memberId" = p_member
            OR c."id" IN (
              SELECT cl."caseId" FROM "Claim" cl
               WHERE cl."tenantId" = p_tenant AND cl."memberId" = p_member AND cl."caseId" IS NOT NULL)
            OR c."id" IN (
              SELECT i."caseId" FROM "Informant" i
               WHERE i."tenantId" = p_tenant AND i."memberId" = p_member))
  ) THEN
    RETURN 'RECENT_CASE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Claim"
     WHERE "tenantId" = p_tenant AND "memberId" = p_member AND "openedAt" >= since
  ) THEN
    RETURN 'RECENT_CLAIM';
  END IF;
  IF m."monthlyPremiumCents" <= 0 THEN
    RETURN 'NOT_ON_COVER';
  END IF;
  RETURN NULL;
END;
$fn$;
